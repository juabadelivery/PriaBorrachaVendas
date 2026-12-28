/**
 * ============================================================================
 * SERVIDOR SEGURO — CLOUDFLARE WORKER (FIREBASE + INFINITEPAY)
 * Projeto Firebase: pria-do-borracha
 * ============================================================================
 *
 * COMO FUNCIONA A BLINDAGEM CONTRA F12 E DETECÇÃO AUTOMÁTICA DE PAGAMENTO:
 * 1. O App / navegador NUNCA envia preços — envia apenas os IDs dos produtos,
 *    quantidades e nomes dos adicionais escolhidos.
 * 2. Este Worker consulta os documentos reais direto no seu Firestore.
 * 3. O Worker recalcula preço, promoção, adicionais e frete em centavos no
 *    servidor, ignorando qualquer manipulação feita no cliente.
 * 4. O Worker gera o link oficial na API do Checkout Integrado da InfinitePay
 *    (com single_payment e validade sincronizada com o tempo limite da loja) usando sua API Key secreta.
 * 5. No retorno ou webhook, o Worker SEMPRE confirma na InfinitePay via
 *    POST /payment_check antes de marcar o pedido como pago e liberar para o bar.
 *
 * VARIÁVEIS DE AMBIENTE (Settings > Variables and Secrets no Cloudflare):
 * - INFINITEPAY_API_KEY  (Secret) : Sua chave inchk_... gerada na InfinitePay
 * - INFINITEPAY_HANDLE   (Text)   : Sua InfiniteTag sem o "$" (ex: praiadoborracha)
 * - FIREBASE_PROJECT_ID  (Text)   : pria-do-borracha
 * - ALLOWED_ORIGIN       (Text)   : *
 * - SITE_URL             (Text, opcional) : URL do site web (se usar cardápio web)
 * - FIREBASE_SERVICE_ACCOUNT_JSON (Secret, opcional):
 *     JSON da conta de serviço do Firebase (caso feche as regras do Firestore).
 * ============================================================================
 */

const INFINITEPAY_API_BASE = 'https://api.checkout.infinitepay.io';

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(request, env);

    // Responde preflight CORS do navegador
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);

    try {
      // 1. Healthcheck rápido para testar se o Worker está no ar
      if (url.pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse({ ok: true, service: 'checkout-blindado-infinitepay' }, 200, corsHeaders);
      }

      // 2. Criar checkout seguro na InfinitePay (preços 100% lidos do Firestore)
      if (url.pathname === '/api/checkout' && request.method === 'POST') {
        return await handleCreateCheckout(request, env, corsHeaders);
      }

      // 3. Webhook oficial enviado pela InfinitePay quando o status muda
      if (url.pathname === '/api/webhook/infinitepay' && request.method === 'POST') {
        return await handleInfinitePayWebhook(request, env);
      }

      // 4. Verificação manual quando o cliente retorna pela redirect_url
      if (url.pathname === '/api/payment-check' && request.method === 'POST') {
        return await handlePaymentCheck(request, env, corsHeaders);
      }

      // 5. Retorno automático da InfinitePay para o App Android (confirma no servidor e volta ao app)
      if (url.pathname === '/api/android-return' && request.method === 'GET') {
        return await handleAndroidReturn(request, env);
      }

      // 6. Link clicável para o WhatsApp que abre direto o App do Entregador na rota do pedido
      if (url.pathname.startsWith('/entrega/') && request.method === 'GET') {
        const orderId = decodeURIComponent(url.pathname.replace('/entrega/', '')).trim();
        return handleDriverDeepLinkRedirect(orderId);
      }

      return jsonResponse({ error: 'Rota não encontrada.' }, 404, corsHeaders);
    } catch (err) {
      console.error('Erro interno no Worker:', err);
      return jsonResponse(
        { error: err.message || 'Erro interno ao processar requisição.' },
        500,
        corsHeaders
      );
    }
  }
};

// ============================================================================
// ROTA 1: CRIAR CHECKOUT BLINDADO (ANTI-F12)
// ============================================================================
async function handleCreateCheckout(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'JSON inválido na requisição.' }, 400, corsHeaders);
  }

  const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
  const apiKey = (env.INFINITEPAY_API_KEY || '').trim();

  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (rawItems.length === 0) {
    return jsonResponse({ error: 'A sacola está vazia.' }, 400, corsHeaders);
  }
  if (rawItems.length > 50) {
    return jsonResponse({ error: 'Limite máximo de itens por pedido excedido.' }, 400, corsHeaders);
  }

  const orderMode = ['delivery', 'pickup', 'table'].includes(body.orderMode) ? body.orderMode : 'delivery';
  const clientPlatform = String(body.clientPlatform || 'web').trim().toLowerCase();
  const userId = String(body.userId || '').trim();
  const deliveryType = String(body.delivery?.type || (orderMode === 'delivery' ? 'home' : 'pickup')).trim();
  const customerName = String(body.customer?.name || '').trim();
  if (!customerName) {
    return jsonResponse({ error: 'Informe o nome do cliente.' }, 400, corsHeaders);
  }

  // Token administrativo opcional (necessário se suas Firestore Rules bloquearem leitura/escrita)
  const accessToken = await getGoogleAccessToken(env);

  // Busca configurações reais da loja no Firestore
  const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
  if (storeConfig.isOpen === false) {
    return jsonResponse({ error: 'A loja está fechada no momento.' }, 403, corsHeaders);
  }

  // Usa a InfiniteTag do ambiente Cloudflare ou a configurada no painel da loja (Firestore)
  const handle = (env.INFINITEPAY_HANDLE || storeConfig.infinitepayHandle || '').trim().replace(/^\$/, '');
  if (!handle && !apiKey) {
    return jsonResponse(
      { error: 'InfinitePay não configurada: informe sua InfiniteTag nas Configurações da Loja ou INFINITEPAY_API_KEY no Cloudflare.' },
      500,
      corsHeaders
    );
  }

  // Busca e valida CADA produto direto no Firestore (ignora qualquer preço vindo do cliente!)
  const verifiedItems = [];
  const infinitePayItems = [];
  let subtotalCents = 0;

  for (const item of rawItems) {
    const productId = String(item.productId || '').trim();
    const qty = Number.parseInt(item.qty, 10);

    // Validação rigorosa de ID e quantidade (evita quantidade negativa ou 0)
    if (!productId || !/^[a-zA-Z0-9_-]{3,128}$/.test(productId)) {
      return jsonResponse({ error: 'ID de produto inválido.' }, 400, corsHeaders);
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
      return jsonResponse({ error: 'Quantidade inválida para um dos produtos.' }, 400, corsHeaders);
    }

    const product = await fetchFirestoreDoc(projectId, `produtos/${productId}`, accessToken);
    if (!product) {
      return jsonResponse({ error: `Produto não encontrado no cadastro (${productId}).` }, 404, corsHeaders);
    }
    if (product.ativo === false) {
      return jsonResponse({ error: `O produto "${product.nome}" está indisponível no momento.` }, 409, corsHeaders);
    }
    if (product.controlarEstoque !== false && Number(product.estoque || 0) < qty) {
      return jsonResponse(
        { error: `Estoque insuficiente para "${product.nome}" (disponível: ${product.estoque || 0}).` },
        409,
        corsHeaders
      );
    }

    // Calcula preço unitário REAL a partir do banco de dados
    const basePrice = Number(product.preco || 0);
    const promoPrice = Number(product.precoPromocional || 0);
    const realUnitPrice = promoPrice > 0 && promoPrice < basePrice ? promoPrice : basePrice;

    if (realUnitPrice <= 0) {
      return jsonResponse({ error: `Produto "${product.nome}" está com preço inválido no cadastro.` }, 400, corsHeaders);
    }

    // Valida adicionais escolhidos contra a lista REAL cadastrada no produto
    const catalogAddons = Array.isArray(product.adicionais) ? product.adicionais : [];
    const requestedAddonNames = Array.isArray(item.addons) ? item.addons.map(a => String(a).trim()) : [];
    const verifiedAddons = [];
    let addonsCents = 0;

    for (const reqName of requestedAddonNames) {
      const found = catalogAddons.find(a => String(a.nome || '').trim() === reqName);
      if (found) {
        const addonCents = toCents(found.preco || 0);
        addonsCents += addonCents;
        verifiedAddons.push({ nome: found.nome, precoCents: addonCents });
      }
    }

    const finalUnitCents = toCents(realUnitPrice) + addonsCents;
    subtotalCents += finalUnitCents * qty;

    const addonSuffix = verifiedAddons.length
      ? ` (+ ${verifiedAddons.map(a => a.nome).join(', ')})`
      : '';

    verifiedItems.push({
      productId,
      nome: product.nome,
      qty,
      unitPriceCents: finalUnitCents,
      adicionais: verifiedAddons,
      obs: String(item.obs || '').trim().slice(0, 140)
    });

    infinitePayItems.push({
      description: `${product.nome}${addonSuffix}`.slice(0, 120),
      quantity: qty,
      price: finalUnitCents
    });
  }

  // Valida pedido mínimo configurado na loja
  const minOrderCents = toCents(storeConfig.minOrder || 0);
  if (minOrderCents > 0 && subtotalCents < minOrderCents) {
    return jsonResponse(
      { error: `Pedido mínimo de R$ ${(minOrderCents / 100).toFixed(2).replace('.', ',')}.` },
      400,
      corsHeaders
    );
  }

  // Adiciona taxa de entrega real se modalidade for delivery
  let deliveryCents = 0;
  if (orderMode === 'delivery') {
    deliveryCents = toCents(storeConfig.deliveryFee || 0);
    if (deliveryCents > 0) {
      infinitePayItems.push({
        description: 'Taxa de entrega',
        quantity: 1,
        price: deliveryCents
      });
    }
  }

  const totalCents = subtotalCents + deliveryCents;

  // Regra da InfinitePay: valor mínimo de R$ 1,00 (100 centavos)
  if (totalCents < 100) {
    return jsonResponse({ error: 'O valor mínimo para pagamento na InfinitePay é R$ 1,00.' }, 400, corsHeaders);
  }

  // Gera identificador único do pedido (order_nsu)
  const randomSuffix = crypto.randomUUID().split('-')[0].toUpperCase();
  const orderNsu = `PB-${Date.now()}-${randomSuffix}`;

  const workerOrigin = new URL(request.url).origin;
  const siteUrl = (env.SITE_URL || request.headers.get('Origin') || workerOrigin).replace(/\/$/, '');
  const redirectUrl = clientPlatform === 'android'
    ? `${workerOrigin}/api/android-return`
    : `${siteUrl}/?pagamento=retorno`;

  // Monta payload oficial do Checkout Integrado InfinitePay
  const formattedPhone = formatBrazilPhoneE164(body.customer?.phone);
  const customerEmail = String(body.customer?.email || '').trim();
  const rawTimeout = Number.parseInt(storeConfig.paymentTimeoutMinutes, 10);
  const paymentTimeoutMinutes = Number.isInteger(rawTimeout)
    ? Math.max(1, Math.min(120, rawTimeout))
    : 15;
  const nowMs = Date.now();
  const paymentExpiresAtMs = nowMs + paymentTimeoutMinutes * 60 * 1000;

  const infinitePayload = {
    items: infinitePayItems,
    order_nsu: orderNsu,
    redirect_url: redirectUrl,
    webhook_url: `${workerOrigin}/api/webhook/infinitepay`,
    customer: {
      name: customerName,
      ...(customerEmail ? { email: customerEmail } : {}),
      ...(formattedPhone ? { phone_number: formattedPhone } : {})
    }
  };

  if (!apiKey) {
    infinitePayload.handle = handle;
  } else {
    // Opções extras de segurança (exigem API Key):
    // - single_payment: impede pagamento duplicado no mesmo link
    // - require_delivery_address: false -> dispensa formulário de endereço na InfinitePay (já coletado via GPS no app)
    // - valid_until: expira exatamente no tempo limite configurado em config/loja (padrão 15 min)
    const expiresAt = new Date(paymentExpiresAtMs).toISOString();
    infinitePayload.options = {
      single_payment: true,
      require_delivery_address: false,
      valid_until: expiresAt
    };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-Api-Key'] = apiKey;

  const ipRes = await fetch(`${INFINITEPAY_API_BASE}/links`, {
    method: 'POST',
    headers,
    body: JSON.stringify(infinitePayload)
  });

  const ipData = await ipRes.json().catch(() => ({}));
  if (!ipRes.ok || !ipData.url) {
    console.error('Erro InfinitePay /links:', ipRes.status, ipData);
    return jsonResponse(
      { error: ipData.message || ipData.error || 'A InfinitePay recusou a criação do link de pagamento.' },
      502,
      corsHeaders
    );
  }

  // Salva o pedido como AGUARDANDO PAGAMENTO no Firestore (só vira pedido ativo após cair na conta!)
  await saveFirestoreDoc(
    projectId,
    `pedidos/${orderNsu}`,
    {
      orderNsu,
      userId,
      status: 'pending',
      orderStatus: 'aguardando_pagamento',
      paymentMethod: 'InfinitePay',
      paymentStatus: 'pendente',
      orderMode,
      deliveryType,
      customerName,
      customerEmail,
      customerPhone: String(body.customer?.phone || '').trim(),
      deliveryAddress: body.delivery || null,
      items: verifiedItems.map(it => ({
        productId: it.productId,
        nome: it.nome,
        qty: it.qty,
        unitPrice: it.unitPriceCents / 100,
        adicionais: it.adicionais.map(a => ({ nome: a.nome, preco: a.precoCents / 100 })),
        obs: it.obs
      })),
      itemsJson: JSON.stringify(verifiedItems),
      subtotal: subtotalCents / 100,
      deliveryFee: deliveryCents / 100,
      total: totalCents / 100,
      subtotalCents,
      deliveryCents,
      totalCents,
      checkoutUrl: ipData.url,
      paymentTimeoutMinutes,
      paymentExpiresAt: paymentExpiresAtMs,
      criadoEm: nowMs,
      atualizadoEm: nowMs
    },
    accessToken
  );

  return jsonResponse(
    {
      ok: true,
      orderNsu,
      checkoutUrl: ipData.url,
      subtotalCents,
      deliveryCents,
      totalCents,
      paymentTimeoutMinutes,
      paymentExpiresAt: paymentExpiresAtMs
    },
    200,
    corsHeaders
  );
}

// ============================================================================
// ROTA 2: WEBHOOK INFINITEPAY (COM DUPLA CONFIRMAÇÃO ANTI-FRAUDE)
// ============================================================================
async function handleInfinitePayWebhook(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: 'Payload inválido.' }, 400);
  }

  const orderNsu = String(payload.order_nsu || '').trim();
  const slug = String(payload.invoice_slug || payload.slug || '').trim();
  const transactionNsu = String(payload.transaction_nsu || '').trim();

  if (!orderNsu || !slug || !transactionNsu) {
    return jsonResponse({ received: true, verified: false }, 200);
  }

  // NUNCA confia apenas no webhook (pois ele não possui assinatura).
  // Consulta diretamente a InfinitePay via /payment_check!
  const check = await verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu });

  if (check.paid === true) {
    await markOrderAsPaid(env, orderNsu, {
      slug,
      transactionNsu,
      captureMethod: check.capture_method || payload.capture_method || '',
      paidAmountCents: Number(check.paid_amount || payload.paid_amount || 0),
      receiptUrl: payload.receipt_url || ''
    });
  }

  return jsonResponse({ received: true, verified: check.paid === true }, 200);
}

// ============================================================================
// ROTA 3: VERIFICAÇÃO NA VOLTA DO CLIENTE (redirect_url)
// ============================================================================
async function handlePaymentCheck(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'JSON inválido.' }, 400, corsHeaders);
  }

  const orderNsu = String(body.order_nsu || '').trim();
  const slug = String(body.slug || '').trim();
  const transactionNsu = String(body.transaction_nsu || '').trim();

  if (!orderNsu || !slug || !transactionNsu) {
    return jsonResponse({ error: 'Parâmetros order_nsu, slug e transaction_nsu são obrigatórios.' }, 400, corsHeaders);
  }

  const check = await verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu });

  if (check.paid === true) {
    await markOrderAsPaid(env, orderNsu, {
      slug,
      transactionNsu,
      captureMethod: check.capture_method || '',
      paidAmountCents: Number(check.paid_amount || 0),
      receiptUrl: String(body.receipt_url || '')
    });
  }

  return jsonResponse(
    {
      ok: true,
      paid: check.paid === true,
      orderNsu,
      captureMethod: check.capture_method || null,
      paidAmountCents: Number(check.paid_amount || 0)
    },
    200,
    corsHeaders
  );
}

// ============================================================================
// ROTA 4: RETORNO AUTOMÁTICO PARA O APP ANDROID (DEEP LINK + CONFIRMAÇÃO)
// ============================================================================
async function handleAndroidReturn(request, env) {
  const url = new URL(request.url);
  const orderNsu = String(url.searchParams.get('order_nsu') || '').trim();
  const slug = String(url.searchParams.get('slug') || '').trim();
  const transactionNsu = String(url.searchParams.get('transaction_nsu') || '').trim();
  const receiptUrl = String(url.searchParams.get('receipt_url') || '').trim();

  let paid = false;
  if (orderNsu && slug && transactionNsu) {
    const check = await verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu });
    if (check.paid === true) {
      paid = true;
      await markOrderAsPaid(env, orderNsu, {
        slug,
        transactionNsu,
        captureMethod: check.capture_method || '',
        paidAmountCents: Number(check.paid_amount || 0),
        receiptUrl
      });
    }
  }

  const deepLinkParams = new URLSearchParams({
    order_nsu: orderNsu,
    slug,
    transaction_nsu: transactionNsu,
    receipt_url: receiptUrl,
    paid: paid ? 'true' : 'false'
  });
  const appDeepLink = `praiadoborracha://pagamento?${deepLinkParams.toString()}`;

  const title = paid ? 'Pagamento Confirmado!' : 'Retornando ao aplicativo...';
  const desc = paid
    ? 'Recebemos a confirmação da InfinitePay. Sua compra foi finalizada com sucesso!'
    : 'Estamos verificando o status do seu pagamento no aplicativo.';

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — Praia do Borracha</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F7F7F7; color: #3E3E3E; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #FFF; border-radius: 20px; padding: 28px 24px; max-width: 380px; width: 100%; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.08); }
    .icon { width: 64px; height: 64px; border-radius: 18px; margin: 0 auto 16px; display: flex; align-items: center; justify-content: center; font-size: 32px; background: ${paid ? '#ECFDF5' : '#FFFBEB'}; color: ${paid ? '#16A34A' : '#D97706'}; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #717171; line-height: 1.5; margin: 0 0 22px; }
    a.btn { display: block; background: #EA1D2C; color: #FFF; text-decoration: none; font-weight: 700; padding: 14px 20px; border-radius: 12px; font-size: 15px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${paid ? '✓' : '⏳'}</div>
    <h1>${title}</h1>
    <p>${desc}</p>
    <a class="btn" href="${appDeepLink}">Voltar ao App Praia do Borracha</a>
  </div>
  <script>
    window.location.href = ${JSON.stringify(appDeepLink)};
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

// ============================================================================
// ROTA 5: LINK CLICÁVEL DO WHATSAPP -> ABRE O APP DO ENTREGADOR NA ROTA
// ============================================================================
function handleDriverDeepLinkRedirect(orderId) {
  const safeOrderId = String(orderId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const encodedId = encodeURIComponent(safeOrderId);
  const customSchemeUrl = `praiadoborrachaentregador://entrega?pedido=${encodedId}`;
  const androidIntentUrl = `intent://entrega?pedido=${encodedId}#Intent;scheme=praiadoborrachaentregador;package=com.praiadoborracha.entregador;end`;

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Entrega ${safeOrderId} — Praia do Borracha</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F7F7F8; color: #2E2E2E; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #FFF; border-radius: 22px; padding: 28px 22px; max-width: 390px; width: 100%; text-align: center; box-shadow: 0 12px 32px rgba(0,0,0,0.08); }
    .icon { width: 68px; height: 68px; border-radius: 20px; margin: 0 auto 14px; display: flex; align-items: center; justify-content: center; font-size: 34px; background: #FEF2F2; }
    .code { display: inline-block; font-family: monospace; font-weight: 800; font-size: 13px; background: #F3F4F6; color: #2E2E2E; padding: 6px 12px; border-radius: 8px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 13px; color: #717171; line-height: 1.5; margin: 0 0 22px; }
    a.btn { display: block; background: #EA1D2C; color: #FFF; text-decoration: none; font-weight: 800; padding: 15px 18px; border-radius: 14px; font-size: 15px; margin-bottom: 10px; }
    a.btn-sec { display: block; background: #16A34A; color: #FFF; text-decoration: none; font-weight: 700; padding: 12px 18px; border-radius: 12px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🛵</div>
    <div class="code">${safeOrderId || 'ENTREGA'}</div>
    <h1>Abrindo App do Entregador</h1>
    <p>Carregando a rota até o cliente e o rastreamento GPS ao vivo do Praia do Borracha.</p>
    <a class="btn" href="${androidIntentUrl}">Abrir no App do Entregador</a>
    <a class="btn-sec" href="${customSchemeUrl}">Abrir link alternativo</a>
  </div>
  <script>
    window.location.href = ${JSON.stringify(androidIntentUrl)};
    setTimeout(function() {
      window.location.href = ${JSON.stringify(customSchemeUrl)};
    }, 800);
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

// ============================================================================
// CONSULTA OFICIAL NA INFINITEPAY: POST /payment_check
// ============================================================================
async function verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu }) {
  const apiKey = (env.INFINITEPAY_API_KEY || '').trim();
  let handle = (env.INFINITEPAY_HANDLE || '').trim().replace(/^\$/, '');

  if (!handle) {
    const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
    const accessToken = await getGoogleAccessToken(env);
    const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
    handle = (storeConfig.infinitepayHandle || '').trim().replace(/^\$/, '');
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-Api-Key'] = apiKey;

  const payload = {
    order_nsu: orderNsu,
    transaction_nsu: transactionNsu,
    slug
  };
  if (!apiKey && handle) payload.handle = handle;

  const res = await fetch(`${INFINITEPAY_API_BASE}/payment_check`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });

  if (!res.ok) return { paid: false };
  return await res.json().catch(() => ({ paid: false }));
}

async function markOrderAsPaid(env, orderNsu, info) {
  const accessToken = await getGoogleAccessToken(env);

  const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
  const existing = await fetchFirestoreDoc(projectId, `pedidos/${orderNsu}`, accessToken);
  if (existing && existing.status === 'paid' && existing.paymentStatus === 'pago') return;

  // Confere se o valor pago bate com o total calculado pelo servidor
  if (existing && info.paidAmountCents > 0 && existing.totalCents && info.paidAmountCents < existing.totalCents) {
    console.warn(`Valor divergente no pedido ${orderNsu}: esperado ${existing.totalCents}, pago ${info.paidAmountCents}`);
    return;
  }

  // Só promove o pedido para a fila "novo" do bar após o dinheiro cair na conta
  // (também recupera automaticamente caso o cliente tenha pago no último segundo antes do cancelamento automático)
  const shouldPromoteToNew =
    !existing ||
    !existing.orderStatus ||
    existing.orderStatus === 'aguardando_pagamento' ||
    (existing.orderStatus === 'cancelado' && existing.canceladoAutomaticamente === true);
  const nextOrderStatus = shouldPromoteToNew ? 'novo' : existing.orderStatus;

  await patchFirestoreDoc(
    projectId,
    `pedidos/${orderNsu}`,
    {
      status: 'paid',
      paymentStatus: 'pago',
      orderStatus: nextOrderStatus,
      ...(existing?.canceladoAutomaticamente === true
        ? { canceladoAutomaticamente: false, motivoCancelamento: '' }
        : {}),
      slug: info.slug,
      transactionNsu: info.transactionNsu,
      captureMethod: info.captureMethod,
      paidAmountCents: info.paidAmountCents,
      receiptUrl: info.receiptUrl,
      pagoEm: Date.now(),
      atualizadoEm: Date.now()
    },
    accessToken
  );
}

// ============================================================================
// UTILITÁRIOS FIREBASE FIRESTORE REST API (SEM DEPENDÊNCIAS EXTERNAS)
// ============================================================================
async function fetchFirestoreDoc(projectId, docPath, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
  const headers = accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
  const res = await fetch(url, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Falha ao consultar Firestore (${res.status})`);
  const data = await res.json();
  return fromFirestoreFields(data.fields || {});
}

async function saveFirestoreDoc(projectId, docPath, obj, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ fields: toFirestoreFields(obj) })
  });
  if (!res.ok) console.error('Erro ao salvar pedido no Firestore:', await res.text());
}

async function patchFirestoreDoc(projectId, docPath, partialObj, accessToken) {
  const keys = Object.keys(partialObj);
  const mask = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}?${mask}`;
  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ fields: toFirestoreFields(partialObj) })
  });
  if (!res.ok) console.error('Erro ao atualizar pedido no Firestore:', await res.text());
}

function fromFirestoreValue(val) {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) return (val.arrayValue.values || []).map(fromFirestoreValue);
  if ('mapValue' in val) return fromFirestoreFields(val.mapValue.fields || {});
  return null;
}

function fromFirestoreFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFirestoreValue) } };
  if (typeof val === 'object') return { mapValue: { fields: toFirestoreFields(val) } };
  return { stringValue: String(val) };
}

function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

// ============================================================================
// AUTENTICAÇÃO GOOGLE SERVICE ACCOUNT VIA WEB CRYPTO (RS256 JWT)
// ============================================================================
async function getGoogleAccessToken(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) return null;

  let sa;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  } catch {
    console.error('FIREBASE_SERVICE_ACCOUNT_JSON inválido.');
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600
    })
  );

  const unsignedJwt = `${header}.${claim}`;
  const key = await importPrivateKey(sa.private_key);
  const signatureBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(unsignedJwt)
  );
  const signature = base64UrlEncodeBytes(new Uint8Array(signatureBuffer));
  const jwt = `${unsignedJwt}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
  });

  if (!tokenRes.ok) {
    console.error('Falha ao obter token OAuth2 do Google:', await tokenRes.text());
    return null;
  }
  const tokenData = await tokenRes.json();
  return tokenData.access_token || null;
}

async function importPrivateKey(pem) {
  const cleanPem = pem
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s+/g, '');
  const binary = atob(cleanPem);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return crypto.subtle.importKey(
    'pkcs8',
    bytes.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

function base64UrlEncode(str) {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ============================================================================
// HELPERS GERAIS E CORS
// ============================================================================
function formatBrazilPhoneE164(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.startsWith('55') && digits.length >= 12 ? `+${digits}` : `+55${digits}`;
}

function toCents(value) {
  return Math.round(Number(value || 0) * 100);
}

function buildCorsHeaders(request, env) {
  const reqOrigin = request.headers.get('Origin') || '*';
  const allowed = env.ALLOWED_ORIGIN ? env.ALLOWED_ORIGIN.trim() : '*';
  const originHeader = allowed === '*' ? '*' : (reqOrigin === allowed ? allowed : allowed);

  return {
    'Access-Control-Allow-Origin': originHeader,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders }
  });
}
