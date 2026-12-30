rules_version = '2';

// ============================================================================
// REGRAS DE SEGURANÇA — CLOUD FIRESTORE (Projeto: pria-do-borracha)
// ============================================================================
// IMPORTANTE:
// Substitua 'COLE_AQUI_O_UID_DO_ADMIN' abaixo pelo seu UID real de administrador
// (o mesmo que você já colocou no Firebase Console -> Firestore -> Regras).
// ============================================================================

service cloud.firestore {
  match /databases/{database}/documents {

    // ---- FUNÇÕES AUXILIARES DE SEGURANÇA ----
    function isSignedIn() {
      return request.auth != null;
    }

    // Coloque aqui o(s) UID(s) de quem pode administrar a loja no cadastro.html
    function isAdmin() {
      return isSignedIn() && request.auth.uid in [
        'COLE_AQUI_O_UID_DO_ADMIN'
      ];
    }

    // (Opcional) UIDs de entregadores autenticados caso ative login no App Entregador no futuro
    function isDriver() {
      return isSignedIn() && request.auth.uid in [
        // 'COLE_AQUI_O_UID_DO_ENTREGADOR'
      ];
    }

    function isOwner(userId) {
      return isSignedIn() && request.auth.uid == userId;
    }

    // Permite ao App do Entregador avançar apenas o status da entrega (nunca preço ou pagamento)
    function isValidDriverOrderUpdate() {
      return resource.data.orderStatus in ['aceito', 'aguardando_entregador', 'pronto']
        && request.resource.data.diff(resource.data).affectedKeys()
          .hasOnly(['orderStatus', 'driverName', 'atualizadoEm', 'statusTimes'])
        && request.resource.data.orderStatus in ['pronto', 'entregue'];
    }

    // ---- 1. CATÁLOGO DE PRODUTOS ----
    match /produtos/{productId} {
      allow read: if true;
      allow write: if isAdmin();
    }

    // ---- 2. BANNERS / CARROSSEL ----
    match /banners/{bannerId} {
      allow read: if true;
      allow write: if isAdmin();
    }

    // ---- 3. CONFIGURAÇÕES DA LOJA (config/loja) ----
    match /config/{docId} {
      allow read: if true;
      allow write: if isAdmin();
    }

    // ---- 4. PERFIS E ENDEREÇOS DOS CLIENTES ----
    match /usuarios/{userId} {
      allow read, create, update: if isOwner(userId) || isAdmin();
      allow delete: if isAdmin();
    }

    // ---- 5. PEDIDOS (BLINDAGEM ANTI-FRAUDE + APP ENTREGADOR) ----
    match /pedidos/{orderId} {
      // Listagem: Admin, Cliente dono do pedido, ou App Entregador (apenas entregas ativas)
      allow list: if isAdmin()
                  || isDriver()
                  || (isSignedIn() && resource.data.userId == request.auth.uid)
                  || resource.data.orderStatus in ['aceito', 'aguardando_entregador', 'pronto'];

      // Leitura individual (link direto da entrega): inclui 'entregue' para exibir a tela de concluído
      allow get: if isAdmin()
                 || isDriver()
                 || (isSignedIn() && resource.data.userId == request.auth.uid)
                 || resource.data.orderStatus in ['aceito', 'aguardando_entregador', 'pronto', 'entregue'];

      // Criação bloqueada no app: somente o worker.js (Service Account) cria pedidos
      allow create: if false;

      // Atualização: Admin completo ou App Entregador (somente status da entrega/nome)
      allow update: if isAdmin() || isValidDriverOrderUpdate();

      // Pedidos nunca são excluídos
      allow delete: if false;
    }

    // ---- BLOQUEIO PADRÃO PARA QUALQUER OUTRA COLEÇÃO ----
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
