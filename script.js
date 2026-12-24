// Walking Talking — conversa por voz em tempo real (WebRTC + Firebase Realtime Database).
// Fluxo: login por e-mail/senha -> tela de salas (criar/entrar) -> conversa na sala.
// Na sala: sinalização via RTDB -> RTCPeerConnection por parceiro -> push-to-talk.
//
// O uid da conta identifica o usuário (nunca o nome: dois "David" não
// podem se sobrescrever). Quem inicia a oferta é quem tem o uid menor,
// para não haver duas ofertas ao mesmo tempo (glare).
//
// Senha de sala: guarda-se SÓ o hash SHA-256 em rooms/{codigo}/meta.passwordHash,
// nunca a senha em texto claro. Limite conhecido: as regras do banco permitem
// leitura a qualquer usuário autenticado, então a senha afasta curiosos, mas
// não é segurança criptográfica contra um usuário autenticado determinado.
//
// Higiene de listeners: toda referência de listener fica guardada (usersListRef,
// signalsRef, minhasSalasRef) e recebe .off() ao sair da sala ou da conta.
// onAuthStateChanged é registrado UMA vez, no nível superior — nunca dentro
// de outro listener — para não duplicar a cada login/logout.

const $ = (id) => document.getElementById(id);
const banner = $("banner-erro");
const toastEl = $("toast");

// --- Constantes ---
// Versão mostrada no rodapé e trocada na presença: os dois celulares
// precisam estar na mesma, senão o sinal de um quebra no outro.
const VERSAO_APP = "2026-12-24.3";
const TAMANHO_MAX_NOME = 30;
const TAMANHO_MIN_SALA = 3;
const TAMANHO_MAX_SALA = 40;
const SENHA_MINIMA_CONTA = 6;
const SENHA_MINIMA_SALA = 4;
// STUN descobre o endereço público; TURN repassa o áudio (criptografado
// ponta a ponta) quando a conexão direta é bloqueada pela rede, ex.: um
// celular no Wi-Fi e outro no 4G/5G. O TURN é o público do OpenRelay
// (metered.ca), gratuito e sem garantia — trocar por um próprio no futuro.
const SERVIDORES_ICE = [
  {
    urls: [
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
      "stun:stun2.l.google.com:19302",
    ],
  },
  { urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject" },
];
const DURACAO_TOAST_MS = 4000;
const MAX_TENTATIVAS_CONEXAO = 2;
const ESPERA_RECONEXAO_MS = 2000;
// Sinal mais velho que isto é resto de uma sessão anterior (o banco guarda
// e reentrega ao entrar de novo): ignorar, senão a oferta velha quebra a nova.
const IDADE_MAX_SINAL_MS = 60000;
const INTERVALO_DIAGNOSTICO_MS = 1000;
// Botão do fone: fala pelo fone desliga sozinha após 60 s, para não ficar
// com o microfone aberto esquecido no bolso.
const DURACAO_MAX_FALA_FONE_MS = 60000;
const DURACAO_VIBRACAO_FONE_MS = 50;
const TAXA_AMOSTRAGEM_AUDIO_SILENCIOSO_HZ = 8000;
const DURACAO_AUDIO_SILENCIOSO_S = 1;
const CHAVE_PREFERENCIA_FONE = "walking-talking-fone-ativo";

// --- Estado ---
let usuario = null; // { uid, name, room }
let authPronto = false;
let modoCriarConta = false;
let localStream = null;
let falando = false;
let foneAtivo = true;
let audioSilencioso = null;
let timerFalaFone = null;
const peerConnections = new Map(); // peerUid -> RTCPeerConnection
const remoteAudios = new Map(); // peerUid -> <audio>
const pendingCandidates = new Map(); // peerUid -> [candidate]
const usuariosConhecidos = new Map(); // peerUid -> { name, conexao }
const tentativasConexao = new Map(); // peerUid -> nº de reconexões tentadas
let usersRef = null; // rooms/{sala}/users/{uid} (presença)
let usersListRef = null; // rooms/{sala}/users (lista)
let signalsRef = null; // rooms/{sala}/signals/{uid}
let minhasSalasRef = null; // users/{uid}/rooms
let renderSalasToken = 0; // invalida leituras de meta de uma renderização antiga
let filaSinais = Promise.resolve(); // sinais processados um de cada vez, em ordem

// --- Utilidades de interface ---
// Registro de diagnóstico (padrão dos scripts .bat: log do que aconteceu,
// para copiar e mandar junto quando algo falha — sem senha nem dado pessoal).
const MAX_REGISTROS_DIAGNOSTICO = 50;
const registroDiagnostico = [];
function registrarDiagnostico(nivel, msg) {
  registroDiagnostico.push("[" + new Date().toLocaleTimeString("pt-BR") + "] " + nivel + ": " + msg);
  if (registroDiagnostico.length > MAX_REGISTROS_DIAGNOSTICO) registroDiagnostico.shift();
}
function mostrarErro(msg) {
  banner.textContent = msg;
  banner.classList.add("ativo");
  registrarDiagnostico("ERRO", msg);
}
function limparErro() {
  banner.textContent = "";
  banner.classList.remove("ativo");
}
// Motivo real da falha, em linguagem simples: o código do Firebase (ex.:
// PERMISSION_DENIED) diz o que aconteceu, em vez de esconder tudo atrás de
// "verifique a internet".
function detalharErro(err) {
  const codigo = err?.code ? String(err.code).replace(/^[^/]+\//, "") : "";
  if (codigo === "PERMISSION_DENIED") return "Permissão negada pelo banco de dados.";
  if (codigo === "UNAVAILABLE") return "Banco de dados indisponível no momento.";
  if (codigo) return "Erro: " + codigo + ".";
  return "Verifique a internet e tente de novo.";
}
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.style.display = "none"; }, DURACAO_TOAST_MS);
}
function mostrarTela(nome) {
  for (const tela of ["tela-login", "tela-salas", "tela-app"]) {
    $(tela).classList.toggle("oculto", tela !== "tela-" + nome);
  }
}

// --- Firebase ---
// Sem initializeApp, firebase.database() lança erro ao carregar o script e
// nenhum listener é ligado — os botões ficam mortos, sem erro visível.
let db = null;
let auth = null;
let authRegistrado = false;
const URLS_SDK_FIREBASE = [
  "https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js",
  "https://www.gstatic.com/firebasejs/9.23.0/firebase-auth-compat.js",
  "https://www.gstatic.com/firebasejs/9.23.0/firebase-database-compat.js",
];

function carregarScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Não carregou: " + src));
    document.head.appendChild(script);
  });
}

// Se o SDK ou a configuração falharem no primeiro carregamento (rede
// instável, cache velho do PWA), tenta carregar de novo uma vez antes de
// desistir — e o erro final mostra o motivo, nunca falha em silêncio.
async function iniciarFirebase(tentativa = 0) {
  try {
    if (typeof firebase === "undefined") throw new Error("SDK do Firebase não carregou.");
    if (typeof firebaseConfig === "undefined") throw new Error("Configuração do Firebase ausente.");
    if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
    db = firebase.database();
    auth = firebase.auth();
    escutarConexaoBanco();
    registrarAuth();
    limparErro();
  } catch (err) {
    console.error(err);
    if (tentativa === 0) {
      registrarDiagnostico("FIREBASE", "Primeira tentativa falhou (" + err.message + "); tentando de novo.");
      mostrarErro("Reconectando ao Firebase…");
      try {
        if (typeof firebase === "undefined") {
          for (const url of URLS_SDK_FIREBASE) await carregarScript(url);
        }
        if (typeof firebaseConfig === "undefined") {
          await carregarScript("./firebase-config.js?recarregar=" + Date.now());
        }
      } catch (erroCarga) { console.error(erroCarga); }
      return iniciarFirebase(1);
    }
    mostrarErro("Não foi possível iniciar o Firebase (" + err.message + "). Verifique a internet e recarregue a página.");
  }
}
// Estado de conexão sempre visível: separa "sem rede" de "voz quebrada".
// .info/connected é o sinal do próprio banco (sinalização), não um palpite.
let bancoConectado = null; // null = ainda sem resposta do banco
function atualizarStatusRede() {
  const el = $("status-rede");
  if (!el) return;
  el.classList.remove("ok", "alerta", "erro");
  if (!navigator.onLine) {
    el.textContent = "Sem internet — a voz volta sozinha ao reconectar";
    el.classList.add("erro");
  } else if (bancoConectado === false) {
    el.textContent = "Reconectando ao servidor de salas…";
    el.classList.add("alerta");
  } else if (bancoConectado === true) {
    el.textContent = "Conectado ao servidor de salas";
    el.classList.add("ok");
  } else {
    el.textContent = "Verificando conexão…";
    el.classList.add("alerta");
  }
}
window.addEventListener("offline", () => {
  registrarDiagnostico("REDE", "Conexão perdida (offline).");
  atualizarStatusRede();
  mostrarErro("Você está sem internet. Ao reconectar, a sala volta sozinha — não precisa sair.");
});
window.addEventListener("online", () => {
  registrarDiagnostico("REDE", "Conexão restabelecida (online).");
  atualizarStatusRede();
  limparErro();
  toast("Conexão restabelecida.");
});
let escutandoBanco = false;
function escutarConexaoBanco() {
  if (!db || escutandoBanco) return;
  escutandoBanco = true;
  db.ref(".info/connected").on("value", (snap) => {
    bancoConectado = snap.val() === true;
    registrarDiagnostico("REDE", bancoConectado ? "Banco conectado." : "Banco desconectado.");
    atualizarStatusRede();
  });
}
atualizarStatusRede();
iniciarFirebase();
// Erro inesperado (ex.: CDN fora do ar) aparece na tela, nunca em silêncio.
window.addEventListener("error", (e) => {
  if (e?.message) mostrarErro("Erro: " + e.message);
});

// --- Autenticação (e-mail/senha) ---
const ERROS_AUTH = {
  "auth/invalid-email": "E-mail inválido. Confira e tente de novo.",
  "auth/invalid-credential": "E-mail ou senha incorretos.",
  "auth/invalid-login-credentials": "E-mail ou senha incorretos.",
  "auth/api-key-not-valid.-please-pass-a-valid-api-key.": "Chave do Firebase recusada. Avise o suporte.",
  "auth/app-not-authorized": "App não autorizado no Firebase. Avise o suporte.",
  "auth/unauthorized-domain": "Este endereço não está autorizado no Firebase. Avise o suporte.",
  "auth/internal-error": "Erro interno do Firebase. Tente de novo em instantes.",
  "auth/user-not-found": "Não há conta com esse e-mail.",
  "auth/wrong-password": "Senha incorreta.",
  "auth/email-already-in-use": "Já existe uma conta com esse e-mail. Tente entrar.",
  "auth/weak-password": "Senha fraca: use pelo menos 6 caracteres.",
  "auth/too-many-requests": "Muitas tentativas. Aguarde um pouco e tente de novo.",
  "auth/network-request-failed": "Sem conexão com a internet. Verifique e tente de novo.",
  "auth/user-disabled": "Essa conta foi desativada.",
  "auth/operation-not-allowed": "Login por e-mail/senha não está ativado. Avise o suporte.",
};
function traduzirErroAuth(err) {
  return ERROS_AUTH[err?.code] ||
    "Não foi possível concluir (" + (err?.code || "erro desconhecido") + "). Verifique os dados e tente de novo.";
}

function atualizarBotoesAuth() {
  $("btn-entrar-auth").disabled = !authPronto;
  $("btn-esqueci-senha").disabled = !authPronto;
}

function alternarModoAuth() {
  modoCriarConta = !modoCriarConta;
  $("campo-nome-exibicao").classList.toggle("oculto", !modoCriarConta);
  $("btn-entrar-auth").textContent = modoCriarConta ? "Criar minha conta" : "Entrar";
  $("btn-alternar-modo").textContent = modoCriarConta
    ? "Já tenho conta — entrar"
    : "Não tenho conta — criar uma";
  $("senha").autocomplete = modoCriarConta ? "new-password" : "current-password";
  limparErro();
}

async function enviarAuth(event) {
  if (event) event.preventDefault();
  limparErro();
  if (!auth || !authPronto) { mostrarErro("Ainda conectando… aguarde um instante."); return; }
  const email = $("email").value.trim();
  const senha = $("senha").value;
  if (!email || !senha) { mostrarErro("Digite e-mail e senha."); return; }
  if (senha.length < SENHA_MINIMA_CONTA) {
    mostrarErro("A senha precisa ter pelo menos 6 caracteres.");
    return;
  }
  const btn = $("btn-entrar-auth");
  btn.disabled = true;
  const textoOriginal = btn.textContent;
  btn.textContent = modoCriarConta ? "Criando conta…" : "Entrando…";
  try {
    if (modoCriarConta) {
      const nome = $("nome-exibicao").value.trim().slice(0, TAMANHO_MAX_NOME);
      if (!nome) { mostrarErro("Digite seu nome para criar a conta."); return; }
      const cred = await auth.createUserWithEmailAndPassword(email, senha);
      await cred.user.updateProfile({ displayName: nome });
      await db.ref(`users/${cred.user.uid}/profile`).set({ name: nome });
      toast("Conta criada. Bem-vindo, " + nome + "!");
    } else {
      await auth.signInWithEmailAndPassword(email, senha);
    }
    // onAuthStateChanged leva para a tela de salas.
  } catch (err) {
    console.error(err);
    mostrarErro(traduzirErroAuth(err));
  } finally {
    btn.disabled = !authPronto;
    btn.textContent = textoOriginal;
  }
}

async function esqueciSenha() {
  limparErro();
  if (!auth || !authPronto) { mostrarErro("Ainda conectando… aguarde um instante."); return; }
  const email = $("email").value.trim();
  if (!email) { mostrarErro("Digite seu e-mail acima para receber o link de redefinição."); return; }
  try {
    await auth.sendPasswordResetEmail(email);
    toast("E-mail de redefinição enviado (pode demorar alguns minutos). Se o e-mail não existir, nenhum e-mail é enviado.");
  } catch (err) {
    console.error(err);
    mostrarErro(traduzirErroAuth(err));
  }
}

async function carregarPerfil(user) {
  let nome = user.displayName || "";
  try {
    const snap = await db.ref(`users/${user.uid}/profile`).get();
    if (snap.exists() && snap.val().name) nome = snap.val().name;
  } catch (err) {
    console.error(err);
  }
  if (!nome) nome = (user.email || "você").split("@")[0];
  return nome;
}

// Registrado uma única vez, assim que o Firebase inicia.
function registrarAuth() {
  if (!auth || authRegistrado) return;
  authRegistrado = true;
  auth.onAuthStateChanged(async (user) => {
    if (user) {
      usuario = { uid: user.uid, name: "", room: "" };
      usuario.name = await carregarPerfil(user);
      $("nome-usuario").textContent = usuario.name;
      mostrarTela("salas");
      carregarMinhasSalas();
    } else {
      usuario = null;
      mostrarTela("login");
    }
    authPronto = true;
    $("status-conexao").textContent = user ? "" : "Conectado. Entre com sua conta.";
    atualizarBotoesAuth();
  });
}

async function sairDaConta() {
  limparErro();
  sairDaSalaSilencioso();
  if (minhasSalasRef) { minhasSalasRef.off(); minhasSalasRef = null; }
  try {
    await auth.signOut();
    toast("Você saiu da conta.");
  } catch (err) {
    console.error(err);
    mostrarErro("Não foi possível sair da conta. Tente de novo.");
  }
}

// --- Salas ---
function normalizarSala(nome) {
  return String(nome || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "");
}

// SHA-256 em hexadecimal. Só o hash vai para o banco, nunca a senha.
async function hashSenha(senha) {
  if (!window.crypto?.subtle) throw new Error("Este navegador não suporta hash de senha.");
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(senha));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function registrarSalaNoIndice(codigo) {
  await db.ref(`users/${usuario.uid}/rooms/${codigo}`).set(true);
}

async function criarSala(event) {
  if (event) event.preventDefault();
  limparErro();
  if (!usuario) { mostrarErro("Entre com sua conta primeiro."); return; }
  const nome = $("nova-sala-nome").value.trim();
  const senha = $("nova-sala-senha").value;
  const confirmar = $("nova-sala-senha-confirmar").value;
  if (nome.length < TAMANHO_MIN_SALA || nome.length > TAMANHO_MAX_SALA) {
    mostrarErro("O nome da sala precisa ter de 3 a 40 caracteres.");
    return;
  }
  const codigo = normalizarSala(nome);
  if (!codigo) { mostrarErro("O nome da sala precisa ter letras ou números."); return; }
  if (senha) {
    if (senha.length < SENHA_MINIMA_SALA) {
      mostrarErro("A senha da sala precisa ter pelo menos 4 caracteres.");
      return;
    }
    if (senha !== confirmar) { mostrarErro("As senhas não conferem."); return; }
  }
  const btn = $("btn-criar-sala");
  btn.disabled = true;
  btn.textContent = "Criando…";
  try {
    const metaRef = db.ref(`rooms/${codigo}/meta`);
    const existe = await metaRef.get();
    if (existe.exists()) { mostrarErro("Já existe uma sala com esse nome."); return; }
    const passwordHash = senha ? await hashSenha(senha) : null;
    await metaRef.set({
      name: nome,
      ownerUid: usuario.uid,
      createdAt: firebase.database.ServerValue.TIMESTAMP,
      private: Boolean(senha),
      passwordHash,
    });
    await registrarSalaNoIndice(codigo);
    $("form-nova-sala").reset();
    toast("Sala criada: " + nome);
    await entrarNaSalaAtiva(codigo, nome, Boolean(senha));
  } catch (err) {
    console.error(err);
    mostrarErro("Não foi possível criar a sala. " + detalharErro(err));
  } finally {
    btn.disabled = false;
    btn.textContent = "Criar sala";
  }
}

async function entrarNaSalaPorNome(event) {
  if (event) event.preventDefault();
  limparErro();
  if (!usuario) { mostrarErro("Entre com sua conta primeiro."); return; }
  const nome = $("entrar-sala-nome").value.trim();
  const senha = $("entrar-sala-senha").value;
  const codigo = normalizarSala(nome);
  if (!codigo) { mostrarErro("Digite o nome da sala."); return; }
  const btn = $("btn-entrar-sala");
  btn.disabled = true;
  btn.textContent = "Entrando…";
  try {
    const snap = await db.ref(`rooms/${codigo}/meta`).get();
    if (!snap.exists()) { mostrarErro("Sala não encontrada."); return; }
    const meta = snap.val();
    if (meta.private) {
      if (!senha) { mostrarErro("Essa sala é privada. Digite a senha."); return; }
      if ((await hashSenha(senha)) !== meta.passwordHash) {
        mostrarErro("Senha incorreta.");
        return;
      }
    }
    await registrarSalaNoIndice(codigo);
    $("form-entrar-sala").reset();
    await entrarNaSalaAtiva(codigo, meta.name, Boolean(meta.private));
  } catch (err) {
    console.error(err);
    mostrarErro("Não foi possível entrar na sala. " + detalharErro(err));
  } finally {
    btn.disabled = false;
    btn.textContent = "Entrar na sala";
  }
}

// Entrar pela lista "Minhas salas": quem já é membro não precisa da senha.
async function entrarNaSalaPorCodigo(codigo) {
  limparErro();
  if (!usuario) { mostrarErro("Entre com sua conta primeiro."); return; }
  try {
    const snap = await db.ref(`rooms/${codigo}/meta`).get();
    if (!snap.exists()) {
      await db.ref(`users/${usuario.uid}/rooms/${codigo}`).remove();
      mostrarErro("Essa sala não existe mais.");
      return;
    }
    const meta = snap.val();
    await entrarNaSalaAtiva(codigo, meta.name, Boolean(meta.private));
  } catch (err) {
    console.error(err);
    mostrarErro("Não foi possível entrar na sala. " + detalharErro(err));
  }
}

function carregarMinhasSalas() {
  if (minhasSalasRef) minhasSalasRef.off();
  minhasSalasRef = db.ref(`users/${usuario.uid}/rooms`);
  minhasSalasRef.on("value", (snap) => {
    const codigos = Object.keys(snap.val() || {});
    renderizarMinhasSalas(codigos);
  });
}

async function renderizarMinhasSalas(codigos) {
  const token = ++renderSalasToken;
  const lista = $("lista-salas");
  lista.innerHTML = "";
  $("lista-salas-vazia").classList.toggle("oculto", codigos.length > 0);
  for (const codigo of codigos) {
    let meta = null;
    try {
      const snap = await db.ref(`rooms/${codigo}/meta`).get();
      meta = snap.exists() ? snap.val() : null;
    } catch (err) {
      console.error(err);
    }
    if (token !== renderSalasToken) return; // uma renderização mais nova assumiu
    const li = document.createElement("li");
    const botao = document.createElement("button");
    botao.type = "button";
    botao.className = "item-sala";
    const cadeado = document.createElement("span");
    cadeado.className = "cadeado";
    cadeado.textContent = meta?.private ? "🔒" : "🔓";
    const nome = document.createElement("span");
    nome.className = "nome";
    nome.textContent = meta?.name || codigo;
    botao.append(cadeado, nome);
    botao.addEventListener("click", () => entrarNaSalaPorCodigo(codigo));
    li.appendChild(botao);
    lista.appendChild(li);
  }
}

// --- Conversa na sala ---
async function entrarNaSalaAtiva(codigo, nomeExibicao, privada) {
  usuario.room = codigo;
  $("nome-sala").textContent = (privada ? "🔒 " : "") + "Sala: " + nomeExibicao;
  try {
    await registrarPresenca();
  } catch (err) {
    console.error(err);
    mostrarErro("Não foi possível entrar na sala. " + detalharErro(err));
    usuario.room = "";
    return;
  }
  mostrarTela("app");
  configurarBotaoFone();
  // Microfone ANTES de escutar usuários e sinais. Se a conexão de voz for
  // criada antes de o microfone existir, ela nasce sem a trilha de áudio e
  // o botão de falar não transmite nada — foi o bug do teste com dois
  // celulares. Os sinais que chegarem nesse meio-tempo ficam guardados no
  // banco e são entregues quando o listener é ligado.
  await pedirMicrofone();
  if (!usuario || usuario.room !== codigo) return; // saiu da sala no meio
  escutarUsuarios();
  escutarSinais();
}

// Pede o microfone já dentro da sala. Se for negado, a pessoa continua na
// sala ouvindo (a conexão nasce só para receber, ver criarConexao).
async function pedirMicrofone() {
  const salaAoPedir = usuario ? usuario.room : "";
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    console.error(err);
    if (!usuario || usuario.room !== salaAoPedir) return;
    mostrarErro("Microfone indisponível: permita o acesso ao microfone no navegador para falar. Você continua ouvindo a sala.");
    const btnFalar = $("btn-falar");
    btnFalar.disabled = true;
    btnFalar.textContent = "🎤 Microfone indisponível";
    return;
  }
  if (!usuario || usuario.room !== salaAoPedir) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  localStream = stream;
  // Trilhas locais começam desligadas: só transmitem enquanto seguro o botão.
  localStream.getTracks().forEach((t) => { t.enabled = false; });
  // O microfone só existe agora: garante a sessão de mídia do fone.
  configurarBotaoFone();
  // Segurança extra: se algum par já tiver conexão sem a trilha (ex.: sinal
  // que chegou antes), adiciona o microfone e renegocia.
  adicionarMicrofoneAosPares();
}

async function registrarPresenca() {
  usersRef = db.ref(`rooms/${usuario.room}/users/${usuario.uid}`);
  await usersRef.set({ name: usuario.name, versao: VERSAO_APP, falando: false, joinedAt: firebase.database.ServerValue.TIMESTAMP });
  usersRef.onDisconnect().remove();
}

// Limpeza completa da sala, sem trocar de tela (usado ao sair da conta).
function sairDaSalaSilencioso() {
  if (!usuario || !usuario.room) return;
  pararDeFalar();
  limparBotaoFone();
  fecharTodasConexoes();
  if (usersRef) { usersRef.remove().catch((e) => console.error(e)); usersRef.off(); usersRef = null; }
  if (usersListRef) { usersListRef.off(); usersListRef = null; }
  if (signalsRef) {
    // Limpa a minha fila de sinais: resto dela quebraria a próxima entrada.
    signalsRef.onDisconnect().cancel();
    signalsRef.remove().catch((e) => console.error(e));
    signalsRef.off();
    signalsRef = null;
  }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  const btnFalar = $("btn-falar");
  btnFalar.disabled = false;
  btnFalar.textContent = "🎤 Aperte para falar";
  usuariosConhecidos.clear();
  tentativasConexao.clear();
  usuario.room = "";
}

function sairDaSala() {
  sairDaSalaSilencioso();
  mostrarTela("salas");
  toast("Você saiu da sala.");
}

// --- Lista de usuários ---
function escutarUsuarios() {
  if (usersListRef) usersListRef.off();
  usersListRef = db.ref(`rooms/${usuario.room}/users`);
  usersListRef.on("value", (snap) => {
    const usuarios = snap.val() || {};
    const idsAgora = new Set(Object.keys(usuarios));
    // Quem saiu: fecha a conexão dele.
    for (const uid of [...usuariosConhecidos.keys()]) {
      if (!idsAgora.has(uid)) fecharConexao(uid);
    }
    const conexoesAntes = new Map([...usuariosConhecidos].map(([uid, d]) => [uid, d.conexao]));
    usuariosConhecidos.clear();
    for (const [uid, dados] of Object.entries(usuarios)) {
      if (uid === usuario.uid) continue;
      usuariosConhecidos.set(uid, {
        name: dados.name || "Sem nome",
        versao: dados.versao || "",
        falando: !!dados.falando,
        conexao: conexoesAntes.get(uid) || "conectando",
      });
    }
    renderizarUsuarios();
    // Eu inicio a oferta para quem tem uid maior que o meu.
    for (const uid of usuariosConhecidos.keys()) {
      if (usuario.uid < uid && !peerConnections.has(uid)) {
        iniciarOferta(uid).catch((err) => {
          console.error(err);
          mostrarErro("Não foi possível conectar a voz com um usuário da sala.");
        });
      }
    }
  });
}

function renderizarUsuarios() {
  const lista = $("lista-usuarios");
  lista.innerHTML = "";
  $("lista-vazia").classList.toggle("oculto", usuariosConhecidos.size > 0);
  for (const [uid, dados] of usuariosConhecidos) {
    const li = document.createElement("li");
    li.id = "usuario-" + uid;
    const bolinha = document.createElement("span");
    bolinha.className = "bolinha";
    const nome = document.createElement("span");
    nome.className = "nome";
    nome.textContent = dados.name;
    const rotulo = document.createElement("span");
    rotulo.className = "rotulo-falando";
    // "falando…" vem do botão segurado no outro celular (presença no banco),
    // não do nível de áudio: é exato, sem falso positivo.
    rotulo.textContent = dados.falando ? "falando…" : "";
    li.classList.toggle("falando", !!dados.falando);
    const conexao = document.createElement("span");
    conexao.className = "rotulo-conexao";
    conexao.textContent = dados.versao !== VERSAO_APP
      ? "versão antiga — fechar e abrir o app"
      : textoConexao(dados.conexao);
    li.append(bolinha, nome, conexao, rotulo);
    lista.appendChild(li);
  }
}

function textoConexao(conexao) {
  if (conexao === "conectado") return "voz conectada";
  if (conexao === "falhou") return "voz falhou";
  return "conectando voz…";
}

function marcarConexao(uid, conexao) {
  const dados = usuariosConhecidos.get(uid);
  if (dados) dados.conexao = conexao;
  const li = $("usuario-" + uid);
  const rotulo = li ? li.querySelector(".rotulo-conexao") : null;
  if (!rotulo) return;
  rotulo.textContent = dados && dados.versao !== VERSAO_APP
    ? "versão antiga — fechar e abrir o app"
    : textoConexao(conexao);
}

function marcarFalando(uid, estaFalando) {
  const dados = usuariosConhecidos.get(uid);
  if (dados) dados.falando = estaFalando;
  const li = $("usuario-" + uid);
  if (!li) return;
  li.classList.toggle("falando", estaFalando);
  const rotulo = li.querySelector(".rotulo-falando");
  if (rotulo) rotulo.textContent = estaFalando ? "falando…" : "";
}

// --- Sinalização via Realtime Database ---
function enviarSinal(paraUid, carga) {
  return db.ref(`rooms/${usuario.room}/signals/${paraUid}`).push({
    from: usuario.uid,
    fromName: usuario.name,
    versao: VERSAO_APP,
    ts: firebase.database.ServerValue.TIMESTAMP,
    ...carga,
  });
}

function escutarSinais() {
  if (signalsRef) signalsRef.off();
  signalsRef = db.ref(`rooms/${usuario.room}/signals/${usuario.uid}`);
  // Se o app fechar sem sair da sala, o banco limpa a minha fila sozinho.
  signalsRef.onDisconnect().remove();
  signalsRef.on("child_added", (snap) => {
    const sinal = snap.val();
    // Um sinal de cada vez, na ordem em que chegou: oferta, resposta e ICE
    // processados ao mesmo tempo se atropelam e a conexão quebra.
    filaSinais = filaSinais.then(async () => {
      try {
        if (sinal?.ts && Date.now() - sinal.ts > IDADE_MAX_SINAL_MS) return;
        await processarSinal(sinal);
      } catch (err) {
        console.error(err);
        mostrarErro("Falha na conexão de voz com " + (sinal?.fromName || "um usuário") +
          " (" + (err?.name || "erro") + ": " + (err?.message || "sem detalhe") + ").");
      } finally {
        snap.ref.remove().catch((e) => console.error(e));
      }
    });
  });
}

function sinalValido(sinal) {
  if (sinal.type === "offer" || sinal.type === "answer") {
    return Boolean(sinal.sdp && typeof sinal.sdp.type === "string" &&
      typeof sinal.sdp.sdp === "string" && sinal.sdp.sdp.length > 0);
  }
  if (sinal.type === "ice") {
    return Boolean(sinal.candidate && typeof sinal.candidate.candidate === "string");
  }
  return false;
}

async function processarSinal(sinal) {
  if (!sinal || !sinal.from || sinal.from === usuario.uid) return;
  if (!sinalValido(sinal)) {
    // Sinal sem SDP/candidato: quase sempre o outro celular está com a
    // versão antiga do app, que gravava o sinal de outro jeito no banco.
    mostrarErro("Sinal inválido de " + (sinal.fromName || "um usuário") +
      ". O outro celular pode estar com a versão antiga: feche e abra o app nos dois celulares.");
    return;
  }
  if (sinal.type === "offer") await receberOferta(sinal);
  else if (sinal.type === "answer") await receberResposta(sinal);
  else if (sinal.type === "ice") await receberIce(sinal);
}

// --- WebRTC ---
function criarConexao(peerUid) {
  const pc = new RTCPeerConnection({ iceServers: SERVIDORES_ICE });
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      enviarSinal(peerUid, { type: "ice", candidate: event.candidate.toJSON() })
        .catch((err) => console.error(err));
    }
  };
  pc.ontrack = (event) => anexarAudioRemoto(peerUid, event.streams[0] || new MediaStream([event.track]));
  pc.oniceconnectionstatechange = () => aoMudarEstadoConexao(peerUid, pc);
  if (localStream) {
    localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  } else {
    // Sem microfone, a oferta precisa de uma linha de áudio para receber:
    // sem isso o SDP nasce sem mídia e nem ouvir funciona.
    pc.addTransceiver("audio", { direction: "recvonly" });
  }
  peerConnections.set(peerUid, pc);
  marcarConexao(peerUid, "conectando");
  return pc;
}

function aoMudarEstadoConexao(peerUid, pc) {
  if (peerConnections.get(peerUid) !== pc) return; // conexão antiga, já trocada
  const estado = pc.iceConnectionState;
  if (estado === "connected" || estado === "completed") {
    tentativasConexao.delete(peerUid);
    marcarConexao(peerUid, "conectado");
    return;
  }
  if (estado === "disconnected") {
    marcarConexao(peerUid, "conectando");
    return;
  }
  if (estado !== "failed") return;
  const nome = usuariosConhecidos.get(peerUid)?.name || "um usuário";
  const tentativas = (tentativasConexao.get(peerUid) || 0) + 1;
  tentativasConexao.set(peerUid, tentativas);
  marcarConexao(peerUid, "falhou");
  if (tentativas > MAX_TENTATIVAS_CONEXAO) {
    mostrarErro("Falha na conexão de voz com " + nome + ". Confira se os dois estão no mesmo Wi-Fi, ou saia e entre na sala de novo.");
    return;
  }
  toast("A voz com " + nome + " falhou. Tentando reconectar…");
  fecharConexao(peerUid, true);
  setTimeout(() => {
    if (!usuario || !usuario.room || !usuariosConhecidos.has(peerUid)) return;
    // Só quem tem uid menor inicia a oferta; o outro lado aguarda a nova.
    if (usuario.uid < peerUid && !peerConnections.has(peerUid)) {
      iniciarOferta(peerUid).catch((err) => console.error(err));
    }
  }, ESPERA_RECONEXAO_MS);
}

// SDP vai como objeto simples { type, sdp }: o RTCSessionDescription cru
// pode não sobreviver à gravação no banco, e o outro lado recebe lixo.
function sdpSimples(pc) {
  if (!pc.localDescription) throw new Error("descrição local ainda não existe");
  return { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
}

async function enviarOferta(peerUid, pc) {
  const oferta = await pc.createOffer();
  await pc.setLocalDescription(oferta);
  await enviarSinal(peerUid, { type: "offer", sdp: sdpSimples(pc) });
}

async function iniciarOferta(peerUid) {
  const pc = criarConexao(peerUid);
  await enviarOferta(peerUid, pc);
}

// Microfone que chegou depois de a conexão nascer: adiciona a trilha e
// renegocia. Com o microfone pedido antes de escutar, isto é só segurança.
function adicionarMicrofoneAosPares() {
  if (!localStream) return;
  for (const [peerUid, pc] of peerConnections) {
    if (pc.getSenders().some((remetente) => remetente.track)) continue;
    localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
    if (pc.signalingState === "stable") {
      enviarOferta(peerUid, pc).catch((err) => console.error(err));
    }
  }
}

async function receberOferta(sinal) {
  let pc = peerConnections.get(sinal.from);
  if (!pc) pc = criarConexao(sinal.from);
  if (pc.signalingState !== "stable") {
    // Duas ofertas ao mesmo tempo (glare): quem tem uid menor mantém a sua
    // e ignora a outra; quem tem uid maior desfaz a sua e aceita a oferta.
    if (usuario.uid < sinal.from) return;
    await pc.setLocalDescription({ type: "rollback" });
  }
  await pc.setRemoteDescription(new RTCSessionDescription(sinal.sdp));
  const resposta = await pc.createAnswer();
  await pc.setLocalDescription(resposta);
  await enviarSinal(sinal.from, { type: "answer", sdp: sdpSimples(pc) });
  await descarregarCandidatosPendentes(sinal.from);
}

async function receberResposta(sinal) {
  const pc = peerConnections.get(sinal.from);
  if (!pc) return;
  // Resposta velha ou duplicada: ignorar em vez de quebrar a conexão nova.
  if (pc.signalingState !== "have-local-offer") return;
  await pc.setRemoteDescription(new RTCSessionDescription(sinal.sdp));
  await descarregarCandidatosPendentes(sinal.from);
}

async function receberIce(sinal) {
  const pc = peerConnections.get(sinal.from);
  if (!pc) return;
  if (!pc.remoteDescription) {
    if (!pendingCandidates.has(sinal.from)) pendingCandidates.set(sinal.from, []);
    pendingCandidates.get(sinal.from).push(sinal.candidate);
    return;
  }
  // Um candidato inválido ou velho não é fatal: os outros ainda conectam.
  try { await pc.addIceCandidate(new RTCIceCandidate(sinal.candidate)); }
  catch (err) { console.error(err); }
}

async function descarregarCandidatosPendentes(peerUid) {
  const pc = peerConnections.get(peerUid);
  const fila = pendingCandidates.get(peerUid) || [];
  pendingCandidates.delete(peerUid);
  if (!pc) return;
  for (const candidato of fila) {
    try { await pc.addIceCandidate(new RTCIceCandidate(candidato)); }
    catch (err) { console.error(err); }
  }
}

function anexarAudioRemoto(peerUid, stream) {
  removerAudioRemoto(peerUid);
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.playsInline = true;
  audio.muted = false;
  audio.volume = 1;
  audio.srcObject = stream;
  // "falando…" não vem da trilha: ela desmuta quando a conexão abre, mesmo
  // sem ninguém falando. Vem da presença (botão segurado no outro celular).
  $("audios").appendChild(audio);
  remoteAudios.set(peerUid, audio);
  tentarCaixaDeSom(audio);
  audio.play().catch((err) => {
    // Autoplay bloqueado pelo navegador: avisa em vez de falhar em silêncio.
    // Qualquer toque na tela tenta tocar de novo (ver ligações de interface).
    console.error(err);
    toast("Toque na tela para ouvir a sala.");
  });
}

// Walkie-talkie tem que sair no alto-falante, não no fone de ouvido da
// ligação. Se o navegador listar a caixa de som, aponta o áudio pra ela.
async function tentarCaixaDeSom(audio) {
  if (!audio.setSinkId || !navigator.mediaDevices?.enumerateDevices) return;
  try {
    const dispositivos = await navigator.mediaDevices.enumerateDevices();
    const caixa = dispositivos.find((d) => d.kind === "audiooutput" &&
      /speaker|alto-falante|loud/i.test(d.label || ""));
    if (caixa) await audio.setSinkId(caixa.deviceId);
  } catch (err) { console.error(err); }
}

function tentarTocarAudiosRemotos() {
  for (const audio of remoteAudios.values()) {
    audio.muted = false;
    audio.volume = 1;
    if (audio.paused) audio.play().catch((err) => console.error(err));
  }
}

// Painel de diagnóstico: mostra onde o áudio para — microfone, rede ou
// reprodução. Atualiza a cada segundo enquanto estiver na sala.
async function atualizarDiagnostico() {
  const texto = $("diagnostico-texto");
  if (!texto || !usuario || !usuario.room) return;
  const simNao = (v) => (v ? "sim" : "não");
  const linhas = [
    "Versão " + VERSAO_APP,
    "Internet (navegador): " + (navigator.onLine ? "online" : "OFFLINE"),
    "Servidor de salas: " + (bancoConectado === null ? "verificando" : bancoConectado ? "conectado" : "DESCONECTADO"),
    "Contexto seguro (HTTPS): " + simNao(window.isSecureContext),
    "Microfone suportado: " + simNao(!!navigator.mediaDevices?.getUserMedia),
    "WebRTC suportado: " + simNao(typeof RTCPeerConnection !== "undefined"),
    "Botão do fone (Media Session): " + simNao("mediaSession" in navigator),
  ];
  const trilhaLocal = localStream
    ? (localStream.getAudioTracks ? localStream.getAudioTracks()[0] : localStream.getTracks()[0])
    : null;
  linhas.push(trilhaLocal
    ? "Meu microfone: " + (trilhaLocal.enabled ? "ligado (falando)" : "desligado") +
      ", estado " + trilhaLocal.readyState + (trilhaLocal.muted ? ", mudo" : "")
    : "Meu microfone: indisponível");
  if (peerConnections.size === 0) linhas.push("Sem conexão de voz ainda.");
  for (const [peerUid, pc] of peerConnections) {
    const nome = usuariosConhecidos.get(peerUid)?.name || peerUid;
    linhas.push(nome + ": ICE " + pc.iceConnectionState + ", conexão " + pc.connectionState);
    try {
      const stats = await pc.getStats();
      let enviado = null, recebido = null, nivelMic = null, par = null;
      const candidatos = new Map();
      stats.forEach((r) => {
        if (r.type === "local-candidate" || r.type === "remote-candidate") candidatos.set(r.id, r.candidateType);
        if (r.type === "outbound-rtp" && r.kind === "audio") enviado = r;
        if (r.type === "inbound-rtp" && r.kind === "audio") recebido = r;
        if (r.type === "media-source" && r.kind === "audio") nivelMic = r.audioLevel;
        if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated) par = r;
      });
      if (nivelMic !== null && nivelMic !== undefined) linhas.push("  nível do meu microfone: " + nivelMic.toFixed(3));
      if (enviado) linhas.push("  enviado: " + enviado.bytesSent + " bytes, " + enviado.packetsSent + " pacotes");
      if (recebido) {
        linhas.push("  recebido: " + recebido.bytesReceived + " bytes, " + recebido.packetsReceived +
          " pacotes, nível " + (recebido.audioLevel ?? 0).toFixed(3));
      }
      if (par) linhas.push("  caminho: " + (candidatos.get(par.localCandidateId) || "?") +
        " → " + (candidatos.get(par.remoteCandidateId) || "?"));
    } catch (err) { linhas.push("  estatísticas indisponíveis: " + err.message); }
    const audio = remoteAudios.get(peerUid);
    linhas.push(audio
      ? "  reprodução: " + (audio.paused ? "pausada" : "tocando") + ", volume " + audio.volume +
        (audio.muted ? ", mudo" : "") + ", tempo " + audio.currentTime.toFixed(1) + "s"
      : "  reprodução: sem elemento de áudio");
  }
  linhas.push("", "Registro recente:", ...(registroDiagnostico.length ? registroDiagnostico : ["(sem eventos)"]));
  texto.textContent = linhas.join("\n");
}

function removerAudioRemoto(peerUid) {
  const audio = remoteAudios.get(peerUid);
  if (audio) { audio.srcObject = null; audio.remove(); remoteAudios.delete(peerUid); }
  // O "falando…" é da presença (botão segurado), não do elemento de áudio.
}

function fecharConexao(peerUid, manterNaLista = false) {
  const pc = peerConnections.get(peerUid);
  if (pc) { pc.close(); peerConnections.delete(peerUid); }
  pendingCandidates.delete(peerUid);
  removerAudioRemoto(peerUid);
  if (manterNaLista) return;
  tentativasConexao.delete(peerUid);
  usuariosConhecidos.delete(peerUid);
  const li = $("usuario-" + peerUid);
  if (li) li.remove();
}

function fecharTodasConexoes() {
  for (const uid of [...peerConnections.keys()]) fecharConexao(uid);
}

// --- Push-to-talk ---
function pararDeFalar() {
  falar(false);
}

function falar(ligando, origem = "tela") {
  if (!localStream || ligando === falando) return;
  falando = ligando;
  localStream.getTracks().forEach((t) => { t.enabled = ligando; });
  $("btn-falar").classList.toggle("falando", ligando);
  $("btn-falar").textContent = ligando ? "🎤 Falando…" : "🎤 Aperte para falar";
  // Avisa a sala na hora: o "falando…" dos outros segue o botão segurado.
  if (usersRef) usersRef.update({ falando: ligando }).catch((err) => console.error(err));
  sincronizarMediaSession();
  if (timerFalaFone) { clearTimeout(timerFalaFone); timerFalaFone = null; }
  if (origem !== "fone") return;
  vibrarFone();
  if (!ligando) return;
  // Segurança do modo fone (alternar, sem segurar): desliga sozinho após
  // 60 s para o microfone não ficar aberto esquecido no bolso.
  timerFalaFone = setTimeout(() => {
    falar(false, "fone");
    toast("Fala encerrada automaticamente após 60 segundos. Toque no fone para falar de novo.");
  }, DURACAO_MAX_FALA_FONE_MS);
}

function vibrarFone() {
  if (!("vibrate" in navigator)) return;
  try { navigator.vibrate(DURACAO_VIBRACAO_FONE_MS); } catch (err) { console.error(err); }
}

// --- Botão do fone de ouvido (Media Session API) ---
// O navegador não entrega "apertou/soltou" do botão do fone, só um toque
// (play/pause). Por isso o fone alterna: 1 toque liga, outro desliga.
// Toque duplo no Android vira "nexttrack": sem handler, para não ligar e
// desligar duas vezes. Toque longo chama o assistente do celular e não
// chega ao site — limite do sistema, não do app.
function alternarFalaFone() {
  if (!foneAtivo || !usuario || !usuario.room) return;
  if (!localStream) {
    toast("Microfone indisponível: permita o acesso ao microfone para falar pelo fone.");
    return;
  }
  falar(!falando, "fone");
}

function sincronizarMediaSession() {
  if (!("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.playbackState = falando ? "playing" : "paused";
  } catch (err) { console.error(err); }
}

function configurarBotaoFone() {
  if (!("mediaSession" in navigator) || !foneAtivo) return false;
  try {
    const nomeSala = $("nome-sala").textContent.replace(/^🔒 Sala: /, "").replace(/^Sala: /, "");
    navigator.mediaSession.metadata = new MediaMetadata({
      title: "Walking Talking",
      artist: nomeSala ? "Sala: " + nomeSala : "Walking Talking",
      album: "Walking Talking",
    });
  } catch (err) { console.error(err); }
  // play e pause chamam o mesmo alternar: o sistema envia um ou outro
  // conforme o playbackState, e um toque sempre inverte o estado.
  for (const acao of ["play", "pause"]) {
    try { navigator.mediaSession.setActionHandler(acao, alternarFalaFone); } catch (err) { console.error(err); }
  }
  try { navigator.mediaSession.setActionHandler("stop", () => falar(false, "fone")); } catch (err) { console.error(err); }
  sincronizarMediaSession();
  iniciarAudioSilencioso();
  return true;
}

function limparBotaoFone() {
  if (timerFalaFone) { clearTimeout(timerFalaFone); timerFalaFone = null; }
  if ("mediaSession" in navigator) {
    try {
      for (const acao of ["play", "pause", "stop"]) navigator.mediaSession.setActionHandler(acao, null);
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
    } catch (err) { console.error(err); }
  }
  if (audioSilencioso) {
    audioSilencioso.pause();
    if (audioSilencioso.src.startsWith("blob:")) URL.revokeObjectURL(audioSilencioso.src);
    audioSilencioso = null;
  }
}

function escreverTextoWav(view, offset, texto) {
  for (let i = 0; i < texto.length; i++) view.setUint8(offset + i, texto.charCodeAt(i));
}

function iniciarAudioSilencioso() {
  if (audioSilencioso || !foneAtivo) return;
  try {
    // Áudio mudo em loop: mantém a sessão de mídia ativa para o sistema
    // rotear o botão do fone para a página. Sem ele, com ninguém falando,
    // não há mídia tocando e o botão pode não chegar ao site.
    const amostras = TAXA_AMOSTRAGEM_AUDIO_SILENCIOSO_HZ * DURACAO_AUDIO_SILENCIOSO_S;
    const buffer = new ArrayBuffer(44 + amostras * 2);
    const view = new DataView(buffer);
    escreverTextoWav(view, 0, "RIFF");
    view.setUint32(4, 36 + amostras * 2, true);
    escreverTextoWav(view, 8, "WAVE");
    escreverTextoWav(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, TAXA_AMOSTRAGEM_AUDIO_SILENCIOSO_HZ, true);
    view.setUint32(28, TAXA_AMOSTRAGEM_AUDIO_SILENCIOSO_HZ * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    escreverTextoWav(view, 36, "data");
    view.setUint32(40, amostras * 2, true);
    audioSilencioso = new Audio(URL.createObjectURL(new Blob([buffer], { type: "audio/wav" })));
    audioSilencioso.loop = true;
    audioSilencioso.muted = true;
    audioSilencioso.volume = 0;
    const promessa = audioSilencioso.play();
    if (promessa) promessa.catch((err) => console.error("Áudio silencioso:", err));
  } catch (err) { console.error(err); }
}

// --- Ligações de interface (todas no nível superior, uma única vez) ---
$("versao-app").textContent = "Versão " + VERSAO_APP;
$("btn-copiar-diagnostico").addEventListener("click", async () => {
  await atualizarDiagnostico();
  try {
    await navigator.clipboard.writeText($("diagnostico-texto").textContent);
    toast("Diagnóstico copiado.");
  } catch {
    toast("Não foi possível copiar. Abra o diagnóstico e selecione o texto.");
  }
});
setInterval(atualizarDiagnostico, INTERVALO_DIAGNOSTICO_MS);
document.addEventListener("pointerdown", tentarTocarAudiosRemotos);
$("form-auth").addEventListener("submit", enviarAuth);
$("btn-alternar-modo").addEventListener("click", alternarModoAuth);
$("btn-esqueci-senha").addEventListener("click", esqueciSenha);
$("form-nova-sala").addEventListener("submit", criarSala);
$("form-entrar-sala").addEventListener("submit", entrarNaSalaPorNome);
$("btn-sair").addEventListener("click", sairDaSala);
$("btn-sair-conta").addEventListener("click", sairDaConta);
$("btn-sair-conta-app").addEventListener("click", sairDaConta);

const btnFalar = $("btn-falar");
btnFalar.addEventListener("pointerdown", (e) => { e.preventDefault(); falar(true); });
btnFalar.addEventListener("pointerup", () => falar(false));
btnFalar.addEventListener("pointerleave", () => falar(false));
btnFalar.addEventListener("pointercancel", () => falar(false));
btnFalar.addEventListener("contextmenu", (e) => e.preventDefault());

// Preferência do botão do fone: ligada por padrão, guardada no aparelho.
const chkFone = $("chk-fone");
if (chkFone) {
  try {
    const salvo = localStorage.getItem(CHAVE_PREFERENCIA_FONE);
    if (salvo !== null) foneAtivo = salvo === "true";
  } catch (err) { console.error(err); }
  chkFone.checked = foneAtivo;
  if (!("mediaSession" in navigator)) {
    chkFone.disabled = true;
    $("dica-fone").textContent = "Este navegador não entrega o botão do fone para o site.";
  }
  chkFone.addEventListener("change", () => {
    foneAtivo = chkFone.checked;
    try { localStorage.setItem(CHAVE_PREFERENCIA_FONE, String(foneAtivo)); } catch (err) { console.error(err); }
    if (!foneAtivo) falar(false, "fone");
    if (foneAtivo && usuario && usuario.room) configurarBotaoFone();
    else limparBotaoFone();
    toast(foneAtivo ? "Botão do fone ativado." : "Botão do fone desativado.");
  });
}

// Registra o service worker para instalar o site como app (PWA).
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js")
      .then(() => registrarDiagnostico("PWA", "Service worker registrado."))
      .catch((err) => {
        console.error("SW:", err);
        registrarDiagnostico("ERRO", "Service worker não registrado: " + (err?.message || err));
      });
  });
}
