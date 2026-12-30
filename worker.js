/**
 * ============================================================================
 * SERVIDOR SEGURO — CLOUDFLARE WORKER (INFINITEPAY OU RECEBIN + ESTOQUE + CRON)
 * Projeto Firebase: pria-do-borracha
 * ============================================================================
 *
 * BLINDAGEM COMPLETA NO SERVIDOR:
 * 1. O App / navegador NUNCA define preços, status de pagamento ou cria pedidos
 *    direto no Firestore — envia apenas IDs dos produtos, quantidades e adicionais.
 * 2. Este Worker lê config/loja (paymentMode: "infinitepay" ou "recebin", nunca
 *    os dois juntos), recalcula preço, promoção, adicionais e frete em centavos
 *    no servidor e cria o pedido blindado no Firestore.
 * 3. Ao confirmar o pagamento (InfinitePay ou Recebin), usa trava de concorrência
 *    (updateTime) para evitar duplicidade e dá BAIXA AUTOMÁTICA NO ESTOQUE.
 * 4. Um Cron Trigger automático (scheduled) roda a cada 5 minutos na nuvem para
 *    conferir pagamentos pendentes na Recebin e cancelar pedidos expirados.
 *
 * VARIÁVEIS DE AMBIENTE (Settings > Variables and Secrets no Cloudflare):
 * - INFINITEPAY_API_KEY           (Secret) : Sua chave inchk_... da InfinitePay
 * - INFINITEPAY_HANDLE            (Text)   : Sua InfiniteTag sem o "$"
 * - FIREBASE_PROJECT_ID           (Text)   : pria-do-borracha
 * - ALLOWED_ORIGIN                (Text)   : *
 * - FIREBASE_SERVICE_ACCOUNT_JSON (Secret) : JSON da conta de serviço do Firebase
 * - RECEBIN_API_BASE              (Text, opcional) : URL base da API Recebin
 * - RECEBIN_CLIENT_ID             (Text, opcional) : Client-Id da Recebin
 * - RECEBIN_BANK_CODE             (Text, opcional) : ISPB de 8 dígitos do banco
 * ============================================================================
 */

const INFINITEPAY_API_BASE = 'https://api.checkout.infinitepay.io';
const DEFAULT_RECEBIN_API_BASE = 'https://api.recebin.com';
const DEFAULT_PAYMENT_TIMEOUT_MINUTES = 15;

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(request, env);

    // Responde preflight CORS do navegador
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);

    try {
      // 1. Healthcheck rápido para testar se o Worker e a Service Account estão ativos
      if (url.pathname === '/api/health' && request.method === 'GET') {
        return jsonResponse(
          {
            ok: true,
            service: 'checkout-blindado-pagamentos',
            supportedProviders: ['infinitepay', 'recebin'],
            hasServiceAccount: Boolean(env.FIREBASE_SERVICE_ACCOUNT_JSON),
            cronEnabled: true
          },
          200,
          corsHeaders
        );
      }

      // 2. Criar checkout seguro (InfinitePay OU Recebin conforme escolhido no painel)
      if (url.pathname === '/api/checkout' && request.method === 'POST') {
        return await handleCreateCheckout(request, env, corsHeaders);
      }

      // 3. Webhook oficial enviado pela InfinitePay quando o status muda
      if (url.pathname === '/api/webhook/infinitepay' && request.method === 'POST') {
        return await handleInfinitePayWebhook(request, env);
      }

      // 4. Verificação de pagamento (InfinitePay ou Recebin)
      if (url.pathname === '/api/payment-check' && request.method === 'POST') {
        return await handlePaymentCheck(request, env, corsHeaders);
      }

      // 5. Recebe o código de verificação de URL enviado pela Recebin (/verification-code?code=******)
      if (url.pathname === '/verification-code' && (request.method === 'GET' || request.method === 'POST')) {
        return await handleRecebinVerificationCode(request, env, corsHeaders);
      }

      // 6. Permite ao painel cadastro.html consultar o último código de verificação da Recebin
      if (url.pathname === '/api/recebin-verification-code' && request.method === 'GET') {
        return await handleGetRecebinVerificationCode(env, corsHeaders);
      }

      // 7. Cancelamento seguro de pedido expirado (chamado pelo App quando o cronômetro zera)
      if (url.pathname === '/api/cancel-expired' && request.method === 'POST') {
        return await handleCancelExpiredRequest(request, env, corsHeaders);
      }

      // 8. Disparar notificação Push (FCM) para o cliente com base no status real salvo no Firestore
      if (url.pathname === '/api/notify-order' && request.method === 'POST') {
        return await handleNotifyOrderRequest(request, env, corsHeaders);
      }

      // 9. Retorno automático (InfinitePay ou Recebin) para o App Android
      if (url.pathname === '/api/android-return' && request.method === 'GET') {
        return await handleAndroidReturn(request, env);
      }

      // 10. Link clicável para o WhatsApp que abre direto o App do Entregador na rota do pedido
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
  },

  // ============================================================================
  // CRON TRIGGER AUTOMÁTICO (RODA NA NUVEM A CADA 5 MINUTOS MESMO COM TUDO FECHADO)
  // ============================================================================
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(cancelAllExpiredOrders(env));
  }
};

// ============================================================================
// ROTA 1: CRIAR CHECKOUT BLINDADO (ANTI-F12 + CRIAÇÃO 100% NO SERVIDOR)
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

  // Token administrativo (Service Account) para acessar o Firestore mesmo com regras travadas
  const accessToken = await getGoogleAccessToken(env);

  // Busca configurações reais da loja no Firestore e valida horário de atendimento (UTC-3 Belém/PA)
  const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
  const openStatus = evaluateStoreOpenStatus(storeConfig);
  if (!openStatus.isOpen) {
    return jsonResponse({ error: openStatus.closedErrorMessage }, 403, corsHeaders);
  }

  // Modo exclusivo escolhido no painel (apenas 1 método ativo por vez: "infinitepay" ou "recebin")
  const activeProvider = storeConfig.paymentMode === 'recebin' ? 'recebin' : 'infinitepay';

  // Usa a InfiniteTag do ambiente Cloudflare ou a configurada no painel da loja (Firestore)
  const handle = (env.INFINITEPAY_HANDLE || storeConfig.infinitepayHandle || '').trim().replace(/^\$/, '');
  const recebinClientId = (env.RECEBIN_CLIENT_ID || storeConfig.recebinClientId || '').trim();
  const recebinBankCode = String(env.RECEBIN_BANK_CODE || storeConfig.recebinBankCode || '').replace(/\D/g, '').trim();
  const recebinAccountIndex = Number.parseInt(storeConfig.recebinAccountIndex, 10);

  if (activeProvider === 'infinitepay' && !handle && !apiKey) {
    return jsonResponse(
      { error: 'InfinitePay não configurada: informe sua InfiniteTag nas Configurações da Loja ou INFINITEPAY_API_KEY no Cloudflare.' },
      500,
      corsHeaders
    );
  }
  if (activeProvider === 'recebin' && (!recebinClientId || !/^\d{8}$/.test(recebinBankCode))) {
    return jsonResponse(
      { error: 'Recebin não configurada: informe o Client ID e o banco (ISPB de 8 dígitos) nas Configurações da Loja.' },
      500,
      corsHeaders
    );
  }

  // Busca e valida CADA produto direto no Firestore (ignora qualquer preço vindo do cliente!)
  const verifiedItems = [];
  const infinitePayItems = [];
  const productCache = new Map();
  const requestedQtyByProduct = new Map();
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

    let product = productCache.get(productId);
    if (!product) {
      product = await fetchFirestoreDoc(projectId, `produtos/${productId}`, accessToken);
      if (!product) {
        return jsonResponse({ error: `Produto não encontrado no cadastro (${productId}).` }, 404, corsHeaders);
      }
      productCache.set(productId, product);
    }

    if (product.ativo === false) {
      return jsonResponse({ error: `O produto "${product.nome}" está indisponível no momento.` }, 409, corsHeaders);
    }

    // Soma a quantidade total caso o mesmo produto apareça mais de uma vez na sacola
    const accumulatedQty = (requestedQtyByProduct.get(productId) || 0) + qty;
    requestedQtyByProduct.set(productId, accumulatedQty);

    if (product.controlarEstoque !== false && Number(product.estoque || 0) < accumulatedQty) {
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

    // Valida adicionais escolhidos contra a lista REAL cadastrada no produto (sem duplicados)
    const catalogAddons = Array.isArray(product.adicionais) ? product.adicionais : [];
    const requestedAddonNames = Array.isArray(item.addons)
      ? [...new Set(item.addons.map(a => String(a).trim()).filter(Boolean))]
      : [];
    const singleSelect = product.adicionaisSelecaoUnica !== false;
    const isAddonRequired = catalogAddons.length > 0 && product.adicionaisObrigatorio === true;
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

    // Aplica no servidor a mesma regra do painel e do app (escolha única por padrão e obrigatoriedade)
    if (isAddonRequired && verifiedAddons.length === 0) {
      return jsonResponse(
        { error: `Escolha uma opção obrigatória para "${product.nome}".` },
        400,
        corsHeaders
      );
    }
    if (singleSelect && verifiedAddons.length > 1) {
      return jsonResponse(
        { error: `O produto "${product.nome}" permite escolher apenas 1 adicional/opção.` },
        400,
        corsHeaders
      );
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

  // Valor mínimo conforme o provedor ativo (InfinitePay: R$ 1,00 | Recebin: R$ 0,01)
  if (activeProvider === 'infinitepay' && totalCents < 100) {
    return jsonResponse({ error: 'O valor mínimo para pagamento na InfinitePay é R$ 1,00.' }, 400, corsHeaders);
  }
  if (totalCents < 1) {
    return jsonResponse({ error: 'Valor inválido para gerar cobrança.' }, 400, corsHeaders);
  }

  // Gera identificador único do pedido (order_nsu)
  const randomSuffix = crypto.randomUUID().split('-')[0].toUpperCase();
  const orderNsu = `PB-${Date.now()}-${randomSuffix}`;

  const workerOrigin = new URL(request.url).origin;
  const siteUrl = (env.SITE_URL || request.headers.get('Origin') || workerOrigin).replace(/\/$/, '');
  const formattedPhone = formatBrazilPhoneE164(body.customer?.phone);
  const customerEmail = String(body.customer?.email || '').trim();
  const paymentTimeoutMinutes = normalizeTimeoutMinutes(storeConfig.paymentTimeoutMinutes);
  const nowMs = Date.now();
  const paymentExpiresAtMs = nowMs + paymentTimeoutMinutes * 60 * 1000;

  let checkoutUrl = '';
  let recebinCode = '';
  let recebinInvoiceId = '';

  if (activeProvider === 'recebin') {
    const recebinRedirectUrl = clientPlatform === 'android'
      ? `${workerOrigin}/api/android-return?provider=recebin&order_nsu=${encodeURIComponent(orderNsu)}`
      : `${siteUrl}/?pagamento=retorno&provider=recebin&order_nsu=${encodeURIComponent(orderNsu)}`;

    const recebinApiBase = getRecebinApiBase(env, storeConfig);
    const recebinRes = await createRecebinInvoice({
      apiBase: recebinApiBase,
      clientId: recebinClientId,
      amountCents: totalCents,
      bankCode: recebinBankCode,
      interfaceRedirectUrl: recebinRedirectUrl,
      accountIndex: Number.isInteger(recebinAccountIndex) && recebinAccountIndex > 0 ? recebinAccountIndex : null
    });

    if (!recebinRes.ok || !recebinRes.paymentLink || !recebinRes.code) {
      return jsonResponse(
        { error: recebinRes.error || 'A Recebin recusou a criação da cobrança Um Toque.' },
        502,
        corsHeaders
      );
    }

    checkoutUrl = recebinRes.paymentLink;
    recebinCode = recebinRes.code;
    recebinInvoiceId = recebinRes.id || '';
  } else {
    const redirectUrl = clientPlatform === 'android'
      ? `${workerOrigin}/api/android-return`
      : `${siteUrl}/?pagamento=retorno`;

    // Monta payload oficial do Checkout Integrado InfinitePay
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
      // - single_payment: impede pagamento duplicado no mesmo link
      // - require_delivery_address: false -> dispensa formulário de endereço na InfinitePay
      // - valid_until: expira exatamente no tempo limite configurado em config/loja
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
    checkoutUrl = ipData.url;
  }

  // Salva o pedido COMPLETO no Firestore (o App Cliente não sobrescreve mais este documento!)
  const savedOk = await saveFirestoreDoc(
    projectId,
    `pedidos/${orderNsu}`,
    {
      orderNsu,
      userId,
      status: 'pending',
      orderStatus: 'aguardando_pagamento',
      paymentProvider: activeProvider,
      paymentMethod: activeProvider === 'recebin' ? 'Recebin (Um Toque)' : 'InfinitePay',
      paymentStatus: 'pendente',
      orderMode,
      deliveryType,
      customerName,
      customerEmail,
      customerPhone: String(body.customer?.phone || '').trim(),
      deliveryAddress: sanitizeDeliveryObject(body.delivery, orderMode, deliveryType),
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
      checkoutUrl,
      ...(activeProvider === 'recebin' ? { recebinCode, recebinInvoiceId } : {}),
      paymentTimeoutMinutes,
      paymentExpiresAt: paymentExpiresAtMs,
      stockDeducted: false,
      stockReturned: false,
      statusTimes: { novo: nowMs },
      criadoEm: nowMs,
      atualizadoEm: nowMs
    },
    accessToken
  );

  if (!savedOk) {
    return jsonResponse(
      { error: 'Não foi possível registrar o pedido no banco de dados. Verifique a FIREBASE_SERVICE_ACCOUNT_JSON no Cloudflare.' },
      500,
      corsHeaders
    );
  }

  return jsonResponse(
    {
      ok: true,
      provider: activeProvider,
      orderNsu,
      checkoutUrl,
      ...(activeProvider === 'recebin' ? { recebinCode } : {}),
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
      provider: 'infinitepay',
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
// ROTA 3: VERIFICAÇÃO DE PAGAMENTO (INFINITEPAY OU RECEBIN)
// ============================================================================
async function handlePaymentCheck(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'JSON inválido.' }, 400, corsHeaders);
  }

  const orderNsu = String(body.order_nsu || body.orderNsu || '').trim();
  const slug = String(body.slug || '').trim();
  const transactionNsu = String(body.transaction_nsu || '').trim();
  const providerHint = String(body.provider || '').trim().toLowerCase();

  if (!orderNsu) {
    return jsonResponse({ error: 'Parâmetro order_nsu é obrigatório.' }, 400, corsHeaders);
  }

  // Se for Recebin (ou se não vieram slug/transaction_nsu da InfinitePay), consulta o pedido e verifica na Recebin
  if (providerHint === 'recebin' || !slug || !transactionNsu) {
    const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
    const accessToken = await getGoogleAccessToken(env);
    const orderDoc = await fetchFirestoreDoc(projectId, `pedidos/${orderNsu}`, accessToken);

    if (!orderDoc) {
      return jsonResponse({ error: 'Pedido não encontrado.' }, 404, corsHeaders);
    }

    if (orderDoc.paymentStatus === 'pago' || orderDoc.status === 'paid') {
      return jsonResponse(
        {
          ok: true,
          paid: true,
          provider: orderDoc.paymentProvider || 'recebin',
          orderNsu,
          captureMethod: orderDoc.captureMethod || 'pix_um_toque',
          paidAmountCents: Number(orderDoc.paidAmountCents || orderDoc.totalCents || 0)
        },
        200,
        corsHeaders
      );
    }

    const recebinCode = String(body.recebinCode || body.code || orderDoc.recebinCode || '').trim();
    if (!recebinCode) {
      return jsonResponse(
        { error: 'Parâmetros de verificação insuficientes para este pedido.' },
        400,
        corsHeaders
      );
    }

    const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
    const recebinApiBase = getRecebinApiBase(env, storeConfig);
    const rbCheck = await verifyPaymentWithRecebin(recebinApiBase, recebinCode);

    if (rbCheck.paid === true) {
      await markOrderAsPaid(env, orderNsu, {
        provider: 'recebin',
        recebinCode,
        captureMethod: 'pix_um_toque',
        paidAmountCents: Number(rbCheck.amountCents || orderDoc.totalCents || 0),
        receiptUrl: ''
      });
    }

    return jsonResponse(
      {
        ok: true,
        paid: rbCheck.paid === true,
        provider: 'recebin',
        orderNsu,
        status: rbCheck.status || 'created',
        captureMethod: rbCheck.paid ? 'pix_um_toque' : null,
        paidAmountCents: Number(rbCheck.amountCents || 0)
      },
      200,
      corsHeaders
    );
  }

  // Fluxo InfinitePay
  const check = await verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu });

  if (check.paid === true) {
    await markOrderAsPaid(env, orderNsu, {
      provider: 'infinitepay',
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
      provider: 'infinitepay',
      orderNsu,
      captureMethod: check.capture_method || null,
      paidAmountCents: Number(check.paid_amount || 0)
    },
    200,
    corsHeaders
  );
}

// ============================================================================
// VERIFICAÇÃO DE DOMÍNIO DA RECEBIN (/verification-code?code=******)
// ============================================================================
async function handleRecebinVerificationCode(request, env, corsHeaders) {
  const url = new URL(request.url);
  let code = String(url.searchParams.get('code') || '').trim();

  if (!code && request.method === 'POST') {
    try {
      const body = await request.json();
      code = String(body.code || '').trim();
    } catch {
      code = '';
    }
  }

  if (code) {
    const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
    const accessToken = await getGoogleAccessToken(env);
    await patchFirestoreDocConditional(
      projectId,
      'config/loja',
      {
        recebinVerificationCode: code,
        recebinVerificationAt: Date.now()
      },
      accessToken,
      null
    );
    console.log('[RECEBIN] Código de verificação de URL recebido:', code);
  }

  return jsonResponse({ ok: true, code }, 200, corsHeaders);
}

async function handleGetRecebinVerificationCode(env, corsHeaders) {
  const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
  const accessToken = await getGoogleAccessToken(env);
  const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
  return jsonResponse(
    {
      ok: true,
      code: storeConfig.recebinVerificationCode || '',
      receivedAt: storeConfig.recebinVerificationAt || null
    },
    200,
    corsHeaders
  );
}

// ============================================================================
// ROTA 4: CANCELAMENTO SEGURO DE PEDIDOS EXPIRADOS (ON-DEMAND + CRON TRIGGER)
// ============================================================================
async function handleCancelExpiredRequest(request, env, corsHeaders) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const orderNsu = String(body.orderNsu || body.order_nsu || '').trim();
  if (orderNsu) {
    if (!/^[a-zA-Z0-9_-]{3,128}$/.test(orderNsu)) {
      return jsonResponse({ error: 'Código de pedido inválido.' }, 400, corsHeaders);
    }
    const result = await cancelSingleExpiredOrder(env, orderNsu);
    return jsonResponse({ ok: true, ...result }, 200, corsHeaders);
  }

  const summary = await cancelAllExpiredOrders(env);
  return jsonResponse({ ok: true, ...summary }, 200, corsHeaders);
}

async function cancelSingleExpiredOrder(env, orderNsu) {
  const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
  const accessToken = await getGoogleAccessToken(env);
  const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
  const defaultTimeoutMin = normalizeTimeoutMinutes(storeConfig.paymentTimeoutMinutes);
  const recebinApiBase = getRecebinApiBase(env, storeConfig);

  const meta = await fetchFirestoreDocWithMeta(projectId, `pedidos/${orderNsu}`, accessToken);
  if (!meta) return { cancelled: false, reason: 'not_found' };

  return await tryCancelExpiredOrderDoc(env, projectId, orderNsu, meta.data, meta.updateTime, defaultTimeoutMin, recebinApiBase, accessToken);
}

async function cancelAllExpiredOrders(env) {
  const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
  const accessToken = await getGoogleAccessToken(env);
  const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
  const defaultTimeoutMin = normalizeTimeoutMinutes(storeConfig.paymentTimeoutMinutes);
  const recebinApiBase = getRecebinApiBase(env, storeConfig);

  const pendingDocs = await queryPendingPaymentOrders(projectId, accessToken);
  let checked = 0;
  let cancelledCount = 0;

  for (const item of pendingDocs) {
    checked++;
    const res = await tryCancelExpiredOrderDoc(
      env,
      projectId,
      item.id,
      item.data,
      item.updateTime,
      defaultTimeoutMin,
      recebinApiBase,
      accessToken
    );
    if (res.cancelled) cancelledCount++;
  }

  if (cancelledCount > 0) {
    console.log(`[CRON] Cancelados automaticamente ${cancelledCount} de ${checked} pedidos expirados.`);
  }
  return { checked, cancelledCount };
}

async function tryCancelExpiredOrderDoc(env, projectId, orderId, data, updateTime, defaultTimeoutMin, recebinApiBase, accessToken) {
  if (!data) return { cancelled: false, reason: 'empty' };
  if (data.orderStatus !== 'aguardando_pagamento' || data.paymentStatus === 'pago' || data.status === 'paid') {
    return { cancelled: false, reason: 'not_waiting_payment' };
  }

  // Antes de cancelar (ou mesmo antes de expirar no Cron), se for pedido Recebin, confere se já foi pago!
  if (data.paymentProvider === 'recebin' && data.recebinCode) {
    const rbCheck = await verifyPaymentWithRecebin(recebinApiBase, data.recebinCode);
    if (rbCheck.paid === true) {
      await markOrderAsPaid(env, orderId, {
        provider: 'recebin',
        recebinCode: data.recebinCode,
        captureMethod: 'pix_um_toque',
        paidAmountCents: Number(rbCheck.amountCents || data.totalCents || 0),
        receiptUrl: ''
      });
      return { cancelled: false, approvedDuringCheck: true, orderNsu: orderId };
    }
  }

  const timeoutMin = normalizeTimeoutMinutes(data.paymentTimeoutMinutes ?? defaultTimeoutMin);
  const createdAt = Number(data.criadoEm || 0);
  const expiresAt = Number(data.paymentExpiresAt || 0) || (createdAt > 0 ? createdAt + timeoutMin * 60 * 1000 : 0);
  const now = Date.now();

  if (expiresAt <= 0 || now < expiresAt) {
    return { cancelled: false, reason: 'not_expired_yet', remainingMs: Math.max(0, expiresAt - now) };
  }

  const patched = await patchFirestoreDocConditional(
    projectId,
    `pedidos/${orderId}`,
    {
      status: 'cancelled',
      orderStatus: 'cancelado',
      paymentStatus: 'expirado',
      motivoCancelamento: `Cancelado automaticamente por falta de pagamento após ${timeoutMin} min.`,
      canceladoAutomaticamente: true,
      atualizadoEm: now
    },
    accessToken,
    updateTime
  );

  return { cancelled: patched, orderNsu: orderId };
}

// ============================================================================
// ROTA 5: RETORNO AUTOMÁTICO PARA O APP ANDROID (INFINITEPAY OU RECEBIN)
// ============================================================================
async function handleAndroidReturn(request, env) {
  const url = new URL(request.url);
  const providerParam = String(url.searchParams.get('provider') || '').trim().toLowerCase();
  const orderNsu = String(url.searchParams.get('order_nsu') || '').trim();
  const slug = String(url.searchParams.get('slug') || '').trim();
  const transactionNsu = String(url.searchParams.get('transaction_nsu') || '').trim();
  const receiptUrl = String(url.searchParams.get('receipt_url') || '').trim();

  let paid = false;
  let provider = providerParam === 'recebin' ? 'recebin' : 'infinitepay';

  if (provider === 'recebin' || (orderNsu && (!slug || !transactionNsu))) {
    provider = 'recebin';
    if (orderNsu) {
      const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
      const accessToken = await getGoogleAccessToken(env);
      const orderDoc = await fetchFirestoreDoc(projectId, `pedidos/${orderNsu}`, accessToken);
      const storeConfig = (await fetchFirestoreDoc(projectId, 'config/loja', accessToken)) || {};
      const recebinCode = String(orderDoc?.recebinCode || '').trim();
      if (orderDoc?.paymentStatus === 'pago' || orderDoc?.status === 'paid') {
        paid = true;
      } else if (recebinCode) {
        const rbCheck = await verifyPaymentWithRecebin(getRecebinApiBase(env, storeConfig), recebinCode);
        if (rbCheck.paid === true) {
          paid = true;
          await markOrderAsPaid(env, orderNsu, {
            provider: 'recebin',
            recebinCode,
            captureMethod: 'pix_um_toque',
            paidAmountCents: Number(rbCheck.amountCents || orderDoc?.totalCents || 0),
            receiptUrl: ''
          });
        }
      }
    }
  } else if (orderNsu && slug && transactionNsu) {
    const check = await verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu });
    if (check.paid === true) {
      paid = true;
      await markOrderAsPaid(env, orderNsu, {
        provider: 'infinitepay',
        slug,
        transactionNsu,
        captureMethod: check.capture_method || '',
        paidAmountCents: Number(check.paid_amount || 0),
        receiptUrl
      });
    }
  }

  const deepLinkParams = new URLSearchParams({
    provider,
    order_nsu: orderNsu,
    slug,
    transaction_nsu: transactionNsu,
    receipt_url: receiptUrl,
    paid: paid ? 'true' : 'false'
  });
  const appDeepLink = `praiadoborracha://pagamento?${deepLinkParams.toString()}`;

  const providerLabel = provider === 'recebin' ? 'Recebin (Um Toque)' : 'InfinitePay';
  const title = paid ? 'Pagamento Confirmado!' : 'Retornando ao aplicativo...';
  const desc = paid
    ? `Recebemos a confirmação da ${providerLabel}. Sua compra foi finalizada com sucesso!`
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
// ROTA 6: LINK CLICÁVEL PARA ABRIR O APP DO ENTREGADOR NA ROTA DO PEDIDO
// ============================================================================
function handleDriverDeepLinkRedirect(orderId) {
  const cleanId = String(orderId || '').trim();
  const deepLink = `praiadoborrachaentregador://entrega?pedido=${encodeURIComponent(cleanId)}`;
  const safeId = cleanId.replace(/[<>&"']/g, '');

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Entrega ${safeId} — Praia do Borracha</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F5F6F8; color: #2E2E2E; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #FFF; border-radius: 20px; padding: 28px 24px; max-width: 380px; width: 100%; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.08); }
    .icon { width: 64px; height: 64px; border-radius: 18px; margin: 0 auto 16px; display: flex; align-items: center; justify-content: center; font-size: 32px; background: #FEF2F2; color: #EA1D2C; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #717171; line-height: 1.5; margin: 0 0 22px; }
    a.btn { display: block; background: #16A34A; color: #FFF; text-decoration: none; font-weight: 700; padding: 14px 20px; border-radius: 12px; font-size: 15px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🛵</div>
    <h1>Abrindo Rota da Entrega</h1>
    <p>Pedido <strong>${safeId}</strong> — toque no botão abaixo caso o App do Entregador não abra automaticamente.</p>
    <a class="btn" href="${deepLink}">Abrir no App do Entregador</a>
  </div>
  <script>
    window.location.href = ${JSON.stringify(deepLink)};
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

// ============================================================================
// VERIFICAÇÃO E CONFIRMAÇÃO DE PAGAMENTOS (INFINITEPAY E RECEBIN)
// ============================================================================
async function verifyPaymentWithInfinitePay(env, { orderNsu, slug, transactionNsu }) {
  const apiKey = (env.INFINITEPAY_API_KEY || '').trim();
  let handle = (env.INFINITEPAY_HANDLE || '').trim().replace(/^\$/, '');

  if (!apiKey && !handle) {
    try {
      const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
      const token = await getGoogleAccessToken(env);
      const cfg = await fetchFirestoreDoc(projectId, 'config/loja', token);
      handle = String(cfg?.infinitepayHandle || '').trim().replace(/^\$/, '');
    } catch {
      handle = '';
    }
  }

  const payload = {
    order_nsu: orderNsu,
    slug,
    transaction_nsu: transactionNsu
  };
  if (!apiKey && handle) payload.handle = handle;

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['X-Api-Key'] = apiKey;

  const res = await fetch(`${INFINITEPAY_API_BASE}/payment_check`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.warn('Erro InfinitePay /payment_check:', res.status, data);
    return { paid: false };
  }
  return {
    paid: data.paid === true,
    capture_method: data.capture_method || '',
    paid_amount: Number(data.paid_amount || 0)
  };
}

function getRecebinApiBase(env, storeConfig) {
  return String(env.RECEBIN_API_BASE || storeConfig?.recebinApiBase || DEFAULT_RECEBIN_API_BASE)
    .trim()
    .replace(/\/$/, '');
}

async function createRecebinInvoice({ apiBase, clientId, amountCents, bankCode, interfaceRedirectUrl, accountIndex }) {
  const payload = {
    amount: amountCents,
    bankCode,
    interfaceRedirectUrl
  };
  if (Number.isInteger(accountIndex) && accountIndex > 0) {
    payload.accountIndex = accountIndex;
  }

  const res = await fetch(`${apiBase}/payment-invoice`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Client-Id': clientId
    },
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  const code = String(data.code || data.invoice?.code || '').trim();
  const paymentLink = String(
    data.paymentLink || data.url || (code ? `https://umtoque.recebin.com/v2/${code}` : '')
  ).trim();

  if (!res.ok || !code || !paymentLink) {
    console.error('Erro Recebin /payment-invoice:', res.status, data);
    return {
      ok: false,
      error: data.message || data.error || 'Erro ao criar cobrança na Recebin.'
    };
  }

  return {
    ok: true,
    id: String(data.id || ''),
    code,
    paymentLink
  };
}

async function verifyPaymentWithRecebin(apiBase, recebinCode) {
  try {
    const res = await fetch(`${apiBase}/payment-invoice?code=${encodeURIComponent(recebinCode)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { paid: false, status: 'error', amountCents: 0 };
    }
    const status = String(data.status || '').trim().toLowerCase();
    const paid = status === 'paid' || status === 'completed' || status === 'approved' || data.paid === true;
    return {
      paid,
      status: status || 'created',
      amountCents: Number(data.amount || 0)
    };
  } catch (err) {
    console.warn('Erro ao consultar Recebin:', err?.message || err);
    return { paid: false, status: 'error', amountCents: 0 };
  }
}

async function markOrderAsPaid(env, orderNsu, details = {}) {
  const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
  const accessToken = await getGoogleAccessToken(env);
  if (!accessToken) {
    console.error('FIREBASE_SERVICE_ACCOUNT_JSON ausente para aprovar o pedido', orderNsu);
    return;
  }

  const meta = await fetchFirestoreDocWithMeta(projectId, `pedidos/${orderNsu}`, accessToken);
  const existing = meta?.data || null;
  if (existing && (existing.paymentStatus === 'pago' || existing.status === 'paid')) {
    return;
  }

  const now = Date.now();
  const isRecebin = details.provider === 'recebin';
  const nextOrderStatus = (!existing?.orderStatus || existing.orderStatus === 'aguardando_pagamento')
    ? 'novo'
    : existing.orderStatus;
  const shouldDeductStock = Boolean(existing && existing.stockDeducted !== true);

  const patchObj = {
    status: 'paid',
    paymentStatus: 'pago',
    paymentProvider: isRecebin ? 'recebin' : 'infinitepay',
    orderStatus: nextOrderStatus,
    captureMethod: details.captureMethod || (isRecebin ? 'pix_um_toque' : ''),
    paidAmountCents: Number(details.paidAmountCents || existing?.totalCents || 0),
    paidAt: now,
    atualizadoEm: now
  };
  if (details.slug) patchObj.invoiceSlug = details.slug;
  if (details.transactionNsu) patchObj.transactionNsu = details.transactionNsu;
  if (details.recebinCode) patchObj.recebinCode = details.recebinCode;
  if (details.receiptUrl) patchObj.receiptUrl = details.receiptUrl;
  if (shouldDeductStock) {
    patchObj.stockDeducted = true;
    patchObj.stockDeductedAt = now;
  }

  const updated = await patchFirestoreDocConditional(
    projectId,
    `pedidos/${orderNsu}`,
    patchObj,
    accessToken,
    meta?.updateTime || null
  );

  // Somente a requisição vencedora (updated === true) executa a baixa de estoque e dispara o Push
  if (updated && shouldDeductStock) {
    await deductStockForOrder(projectId, existing, accessToken);
  }
  if (updated && nextOrderStatus === 'novo') {
    await sendOrderStatusPushNotification(env, orderNsu, {
      accessToken,
      orderData: {
        ...(existing || {}),
        orderNsu,
        orderStatus: nextOrderStatus
      }
    });
  }
}

// ============================================================================
// NOTIFICAÇÕES PUSH GRATUITAS PARA O CLIENTE (FCM HTTP v1 — ZERO LOOP / ZERO LEITURA EXTRA)
// ============================================================================
async function handleNotifyOrderRequest(request, env, corsHeaders) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'JSON inválido.' }, 400, corsHeaders);
  }

  const orderId = String(body.orderId || body.orderNsu || '').trim();
  if (!orderId || !/^[a-zA-Z0-9_-]{3,128}$/.test(orderId)) {
    return jsonResponse({ error: 'Código do pedido inválido.' }, 400, corsHeaders);
  }

  const result = await sendOrderStatusPushNotification(env, orderId);
  return jsonResponse({ ok: true, ...result }, 200, corsHeaders);
}

function buildOrderNotificationContent(orderId, orderData) {
  const status = String(orderData?.orderStatus || '').trim();
  const isDelivery = orderData?.orderMode !== 'pickup';
  const code = String(orderData?.orderNsu || orderId).trim();
  const driver = String(orderData?.driverName || '').trim();
  const reason = String(orderData?.motivoCancelamento || '').trim();

  switch (status) {
    case 'novo':
      return {
        title: 'Pedido confirmado! ✅',
        body: `Seu pedido ${code} foi confirmado e já chegou no painel da loja.`
      };
    case 'aceito':
      return {
        title: 'Pedido em separação! 🍺',
        body: `A loja aceitou o pedido ${code} e já está separando seus itens.`
      };
    case 'aguardando_entregador':
      return {
        title: 'Pedido pronto! 📦',
        body: `Tudo separado e bem gelado! Só aguardando o entregador sair com o pedido ${code}.`
      };
    case 'pronto':
      return isDelivery
        ? {
            title: 'Saiu para entrega! 🛵',
            body: `${driver ? `${driver} saiu` : 'O entregador saiu'} com o pedido ${code}. Toque para acompanhar no mapa ao vivo!`
          }
        : {
            title: 'Pronto para retirada! 🏪',
            body: `Seu pedido ${code} já está pronto e te esperando no balcão da loja.`
          };
    case 'entregue':
      return isDelivery
        ? {
            title: 'Pedido entregue! 🎉',
            body: `Seu pedido ${code} foi entregue. Obrigado por pedir na Praia do Borracha!`
          }
        : {
            title: 'Pedido retirado! 🎉',
            body: `Obrigado por pedir na Praia do Borracha! Bom proveito!`
          };
    case 'cancelado':
      return {
        title: 'Pedido cancelado ❌',
        body: reason
          ? `Seu pedido ${code} foi cancelado. Motivo: ${reason}`
          : `Seu pedido ${code} foi cancelado pela loja. Toque para ver detalhes.`
      };
    default:
      return null;
  }
}

async function sendOrderStatusPushNotification(env, orderId, opts = {}) {
  try {
    const projectId = env.FIREBASE_PROJECT_ID || 'pria-do-borracha';
    const accessToken = opts.accessToken || (await getGoogleAccessToken(env));
    if (!accessToken) {
      return { sent: false, reason: 'no_service_account' };
    }

    // Sempre lê o status real do pedido no Firestore (impede envio de texto falso de fora)
    const orderData = opts.orderData || (await fetchFirestoreDoc(projectId, `pedidos/${orderId}`, accessToken));
    if (!orderData) {
      return { sent: false, reason: 'order_not_found' };
    }

    const status = String(orderData.orderStatus || '').trim();
    if (!status || status === 'aguardando_pagamento') {
      return { sent: false, reason: 'status_not_notifiable' };
    }

    if (orderData.lastNotifiedStatus === status) {
      return { sent: false, reason: 'already_notified' };
    }

    const userId = String(orderData.userId || '').trim();
    if (!userId) {
      return { sent: false, reason: 'no_user_id' };
    }

    const content = buildOrderNotificationContent(orderId, orderData);
    if (!content) {
      return { sent: false, reason: 'unsupported_status' };
    }

    // 1 única leitura no perfil do cliente para pegar o fcmToken
    const userDoc = await fetchFirestoreDoc(projectId, `usuarios/${userId}`, accessToken);
    const fcmToken = String(userDoc?.fcmToken || '').trim();
    if (!fcmToken) {
      return { sent: false, reason: 'no_fcm_token' };
    }

    const fcmRes = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: {
          token: fcmToken,
          notification: {
            title: content.title,
            body: content.body
          },
          data: {
            orderId: String(orderId),
            orderNsu: String(orderData.orderNsu || orderId),
            orderStatus: status
          },
          android: {
            priority: 'HIGH',
            notification: {
              channel_id: 'pb_order_updates',
              sound: 'default',
              color: '#EA1D2C'
            }
          }
        }
      })
    });

    if (!fcmRes.ok) {
      const errTxt = await fcmRes.text().catch(() => '');
      console.warn(`[FCM] Falha ao enviar push para ${orderId} (${fcmRes.status}):`, errTxt);
      // Se o token foi desinstalado/invalidado, limpa do perfil para não tentar de novo
      if (errTxt.includes('UNREGISTERED') || errTxt.includes('INVALID_ARGUMENT')) {
        await patchFirestoreDocConditional(projectId, `usuarios/${userId}`, { fcmToken: '' }, accessToken, null);
      }
      return { sent: false, reason: 'fcm_error', status: fcmRes.status };
    }

    await patchFirestoreDocConditional(
      projectId,
      `pedidos/${orderId}`,
      { lastNotifiedStatus: status, lastNotifiedAt: Date.now() },
      accessToken,
      null
    );

    return { sent: true, orderId, status };
  } catch (err) {
    console.warn('[FCM] Erro inesperado ao enviar push:', err?.message || err);
    return { sent: false, reason: 'exception' };
  }
}

async function deductStockForOrder(projectId, orderData, accessToken) {
  let items = Array.isArray(orderData.items) ? orderData.items : [];
  if (items.length === 0 && typeof orderData.itemsJson === 'string') {
    try {
      const parsed = JSON.parse(orderData.itemsJson);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = [];
    }
  }
  if (items.length === 0) return;

  // Agrupa quantidades por productId (caso o mesmo item esteja repetido na sacola)
  const qtyByProduct = new Map();
  for (const it of items) {
    const pid = String(it.productId || '').trim();
    const qty = Number.parseInt(it.qty, 10) || 0;
    if (!pid || qty <= 0) continue;
    qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + qty);
  }

  for (const [productId, qtyToDeduct] of qtyByProduct.entries()) {
    await deductSingleProductStock(projectId, productId, qtyToDeduct, accessToken);
  }
}

async function deductSingleProductStock(projectId, productId, qtyToDeduct, accessToken) {
  // Até 3 tentativas com controle otimista (updateTime) caso 2 clientes comprem juntos
  for (let attempt = 0; attempt < 3; attempt++) {
    const meta = await fetchFirestoreDocWithMeta(projectId, `produtos/${productId}`, accessToken);
    if (!meta || !meta.data) return;
    if (meta.data.controlarEstoque === false) return;

    const currentStock = Number(meta.data.estoque || 0);
    const nextStock = Math.max(0, currentStock - qtyToDeduct);

    const ok = await patchFirestoreDocConditional(
      projectId,
      `produtos/${productId}`,
      {
        estoque: nextStock,
        atualizadoEm: Date.now()
      },
      accessToken,
      meta.updateTime
    );
    if (ok) return;
  }
  console.warn(`Não foi possível concluir a baixa de estoque do produto ${productId} após 3 tentativas.`);
}

// ============================================================================
// UTILITÁRIOS FIREBASE FIRESTORE REST API (SEM DEPENDÊNCIAS EXTERNAS)
// ============================================================================
async function fetchFirestoreDoc(projectId, docPath, accessToken) {
  const meta = await fetchFirestoreDocWithMeta(projectId, docPath, accessToken);
  return meta ? meta.data : null;
}

async function fetchFirestoreDocWithMeta(projectId, docPath, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
  const headers = accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
  const res = await fetch(url, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Falha ao consultar Firestore (${res.status})`);
  const doc = await res.json();
  return {
    data: fromFirestoreFields(doc.fields || {}),
    updateTime: doc.updateTime || null
  };
}

async function queryPendingPaymentOrders(projectId, accessToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:runQuery`;
  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  const queryPayload = {
    structuredQuery: {
      from: [{ collectionId: 'pedidos' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'orderStatus' },
          op: 'EQUAL',
          value: { stringValue: 'aguardando_pagamento' }
        }
      },
      limit: 100
    }
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(queryPayload)
  });

  if (!res.ok) {
    console.error('Erro ao consultar pedidos pendentes no Firestore:', res.status, await res.text());
    return [];
  }

  const rows = await res.json().catch(() => []);
  if (!Array.isArray(rows)) return [];

  const results = [];
  for (const row of rows) {
    const doc = row?.document;
    if (!doc || !doc.name) continue;
    const id = doc.name.split('/').pop();
    results.push({
      id,
      data: fromFirestoreFields(doc.fields || {}),
      updateTime: doc.updateTime || null
    });
  }
  return results;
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
  if (!res.ok) {
    console.error('Erro ao salvar documento no Firestore:', res.status, await res.text());
    return false;
  }
  return true;
}

async function patchFirestoreDocConditional(projectId, docPath, partialObj, accessToken, expectedUpdateTime = null) {
  const keys = Object.keys(partialObj);
  const params = keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`);
  if (expectedUpdateTime) {
    params.push(`currentDocument.updateTime=${encodeURIComponent(expectedUpdateTime)}`);
  }
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}?${params.join('&')}`;
  const headers = { 'Content-Type': 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  const res = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ fields: toFirestoreFields(partialObj) })
  });

  if (res.status === 400 || res.status === 409) {
    // Pré-condição (updateTime) mudou: outra requisição já atualizou este documento
    return false;
  }
  if (!res.ok) {
    console.error('Erro ao atualizar documento no Firestore:', res.status, await res.text());
    return false;
  }
  return true;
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
      scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging',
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
function parseTimeToMinutes(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number.parseInt(m[1], 10);
  const min = Number.parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Avalia se a loja está aberta usando o relógio oficial do servidor no fuso Belém/PA (UTC-3).
 * Suporta modo automático com virada de madrugada (ex.: 18:00 às 02:00) e modos manuais.
 */
function evaluateStoreOpenStatus(storeConfig, nowMs = Date.now()) {
  const mode = String(storeConfig?.scheduleMode || '').trim().toLowerCase();
  const hours = storeConfig?.openingHours && typeof storeConfig.openingHours === 'object'
    ? storeConfig.openingHours
    : null;

  if (mode === 'closed' || (!mode && storeConfig?.isOpen === false)) {
    return { isOpen: false, closedErrorMessage: 'A loja está fechada no momento.' };
  }
  if (mode === 'open' || !mode || !hours || Object.keys(hours).length === 0) {
    return { isOpen: true, closedErrorMessage: '' };
  }

  // Belém / Pará é UTC-3 o ano todo (sem horário de verão)
  const belemNow = new Date(nowMs - 3 * 60 * 60 * 1000);
  const today = belemNow.getUTCDay();
  const nowMin = belemNow.getUTCHours() * 60 + belemNow.getUTCMinutes();
  const dayNames = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

  // 1. Verifica se ainda está dentro de um turno da madrugada iniciado ontem
  const prevDay = (today + 6) % 7;
  const prevCfg = hours[String(prevDay)];
  if (prevCfg && prevCfg.enabled === true) {
    const pOpen = parseTimeToMinutes(prevCfg.open);
    const pClose = parseTimeToMinutes(prevCfg.close);
    if (pOpen !== null && pClose !== null && pClose < pOpen && nowMin < pClose) {
      return { isOpen: true, closedErrorMessage: '' };
    }
  }

  // 2. Verifica o horário de hoje
  const todayCfg = hours[String(today)];
  if (todayCfg && todayCfg.enabled === true) {
    const tOpen = parseTimeToMinutes(todayCfg.open);
    const tClose = parseTimeToMinutes(todayCfg.close);
    if (tOpen !== null && tClose !== null) {
      if (tOpen === tClose) return { isOpen: true, closedErrorMessage: '' };
      if (tClose > tOpen && nowMin >= tOpen && nowMin < tClose) {
        return { isOpen: true, closedErrorMessage: '' };
      }
      if (tClose < tOpen && nowMin >= tOpen) {
        return { isOpen: true, closedErrorMessage: '' };
      }
    }
  }

  // 3. Fechada agora: informa quando reabre
  for (let offset = 0; offset < 7; offset++) {
    const d = (today + offset) % 7;
    const cfg = hours[String(d)];
    if (!cfg || cfg.enabled !== true) continue;
    const openMin = parseTimeToMinutes(cfg.open);
    if (openMin === null) continue;
    if (offset === 0 && openMin > nowMin) {
      return { isOpen: false, closedErrorMessage: `A loja está fechada agora. Abre hoje às ${cfg.open}.` };
    }
    if (offset === 1) {
      return { isOpen: false, closedErrorMessage: `A loja está fechada agora. Abre amanhã às ${cfg.open}.` };
    }
    if (offset >= 2) {
      return { isOpen: false, closedErrorMessage: `A loja está fechada agora. Abre ${dayNames[d]} às ${cfg.open}.` };
    }
  }

  return { isOpen: false, closedErrorMessage: 'A loja está fechada no momento.' };
}

function normalizeTimeoutMinutes(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed)) return DEFAULT_PAYMENT_TIMEOUT_MINUTES;
  return Math.max(1, Math.min(120, parsed));
}

function sanitizeDeliveryObject(raw, orderMode, deliveryType) {
  if (orderMode !== 'delivery' || !raw || typeof raw !== 'object') return null;
  const out = {
    type: deliveryType || 'home',
    label: String(raw.label || 'Casa').trim().slice(0, 60),
    street: String(raw.street || '').trim().slice(0, 140),
    number: String(raw.number || '').trim().slice(0, 30),
    district: String(raw.district || '').trim().slice(0, 100),
    reference: String(raw.reference || '').trim().slice(0, 140),
    mapsUrl: String(raw.mapsUrl || '').trim().slice(0, 220)
  };
  if (typeof raw.lat === 'number' && Number.isFinite(raw.lat)) out.lat = raw.lat;
  if (typeof raw.lng === 'number' && Number.isFinite(raw.lng)) out.lng = raw.lng;
  return out;
}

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
