// Walking Talking — conversa por voz em tempo real (WebRTC + Firebase Realtime Database).
// Fluxo: login anônimo -> entrar numa sala -> sinalização via RTDB ->
// RTCPeerConnection por parceiro -> push-to-talk com o microfone.
//
// O uid anônimo identifica o usuário (nunca o nome: dois "David" não
// podem se sobrescrever). Quem inicia a oferta é quem tem o uid menor,
// para não haver duas ofertas ao mesmo tempo (glare).

const $ = (id) => document.getElementById(id);
const banner = $("banner-erro");
const toastEl = $("toast");

// --- Constantes ---
const TAMANHO_MAX_NOME = 30;
const TAMANHO_MAX_SALA = 40;
const STUN_URL = "stun:stun.l.google.com:19302";
const SALA_OUTRA = "outra";
const DURACAO_TOAST_MS = 4000;

// --- Estado ---
let usuario = null; // { uid, name, room }
let localStream = null;
let falando = false;
let pronto = false; // login anônimo concluído
const peerConnections = new Map(); // peerUid -> RTCPeerConnection
const remoteAudios = new Map(); // peerUid -> <audio>
const pendingCandidates = new Map(); // peerUid -> [candidate]
const usuariosConhecidos = new Map(); // peerUid -> { name }
let usersRef = null;
let signalsRef = null;

// --- Utilidades de interface ---
function mostrarErro(msg) {
  banner.textContent = msg;
  banner.classList.add("ativo");
}
function limparErro() {
  banner.textContent = "";
  banner.classList.remove("ativo");
}
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.style.display = "none"; }, DURACAO_TOAST_MS);
}

// --- Firebase ---
// Sem initializeApp, firebase.database() lança erro ao carregar o script e
// nenhum listener é ligado — o botão Entrar fica morto, sem erro visível.
let db = null;
let auth = null;
try {
  if (typeof firebase === "undefined") throw new Error("SDK do Firebase não carregou.");
  if (typeof firebaseConfig === "undefined") throw new Error("Configuração do Firebase ausente.");
  firebase.initializeApp(firebaseConfig);
  db = firebase.database();
  auth = firebase.auth();
} catch (err) {
  console.error(err);
  mostrarErro("Não foi possível iniciar o Firebase. Verifique a internet e recarregue a página.");
}
// Erro inesperado (ex.: CDN fora do ar) aparece na tela, nunca em silêncio.
window.addEventListener("error", (e) => {
  if (e?.message) mostrarErro("Erro: " + e.message);
});

async function conectarAnonimo() {
  if (!auth) return;
  try {
    const cred = await auth.signInAnonymously();
    usuario = { uid: cred.user.uid, name: "", room: "" };
    pronto = true;
    $("status-conexao").textContent = "Conectado. Escolha um nome e uma sala.";
    $("btn-entrar").disabled = false;
  } catch (err) {
    console.error(err);
    $("status-conexao").textContent = "";
    mostrarErro("Não foi possível conectar. Verifique a internet e recarregue a página.");
  }
}

// --- Sala ---
function normalizarSala(nome) {
  return String(nome || "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}
function salaEscolhida() {
  const sel = $("sala").value;
  if (sel !== SALA_OUTRA) return sel;
  return normalizarSala($("sala-personalizada").value);
}

// --- Entrar / sair ---
async function entrar(event) {
  if (event) event.preventDefault();
  limparErro();
  if (!pronto || !usuario) { mostrarErro("Ainda conectando… aguarde um instante."); return; }
  const nome = $("nome").value.trim().slice(0, TAMANHO_MAX_NOME);
  if (!nome) { mostrarErro("Digite seu nome."); return; }
  const sala = salaEscolhida();
  if (!sala) { mostrarErro("Escolha ou digite o nome da sala."); return; }

  const btn = $("btn-entrar");
  btn.disabled = true;
  btn.textContent = "Entrando…";
  usuario.name = nome;
  usuario.room = sala;
  $("nome-sala").textContent = "Sala: " + sala;

  try {
    await registrarPresenca();
  } catch (err) {
    console.error(err);
    mostrarErro("Não foi possível entrar na sala. Verifique a internet e tente de novo.");
    btn.disabled = false;
    btn.textContent = "Entrar";
    return;
  }
  escutarUsuarios();
  escutarSinais();

  $("tela-login").classList.add("oculto");
  $("tela-app").classList.remove("oculto");
  btn.disabled = false;
  btn.textContent = "Entrar";
  // Microfone DEPOIS de entrar na sala: se a permissão travar ou for negada,
  // a pessoa já está na sala e vê o aviso, em vez de ficar presa no login.
  pedirMicrofone();
}

// Pede o microfone sem travar a entrada na sala.
async function pedirMicrofone() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
  } catch (err) {
    console.error(err);
    mostrarErro("Microfone indisponível: permita o acesso ao microfone no navegador para falar. Você continua ouvindo a sala.");
    const btnFalar = $("btn-falar");
    btnFalar.disabled = true;
    btnFalar.textContent = "🎤 Microfone indisponível";
    return;
  }
  // Trilhas locais começam desligadas: só transmitem enquanto seguro o botão.
  localStream.getTracks().forEach((t) => { t.enabled = false; });
}

async function registrarPresenca() {
  usersRef = db.ref(`rooms/${usuario.room}/users/${usuario.uid}`);
  await usersRef.set({ name: usuario.name, joinedAt: firebase.database.ServerValue.TIMESTAMP });
  usersRef.onDisconnect().remove();
}

function sair() {
  pararDeFalar();
  fecharTodasConexoes();
  if (usersRef) { usersRef.remove().catch((e) => console.error(e)); usersRef.off(); usersRef = null; }
  if (signalsRef) { signalsRef.off(); signalsRef = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  const btnFalarSair = $("btn-falar");
  btnFalarSair.disabled = false;
  btnFalarSair.textContent = "🎤 Aperte para falar";
  usuariosConhecidos.clear();
  $("tela-app").classList.add("oculto");
  $("tela-login").classList.remove("oculto");
  $("btn-entrar").disabled = !pronto;
  toast("Você saiu da sala.");
}

// --- Lista de usuários ---
function escutarUsuarios() {
  db.ref(`rooms/${usuario.room}/users`).on("value", (snap) => {
    const usuarios = snap.val() || {};
    const idsAgora = new Set(Object.keys(usuarios));
    // Quem saiu: fecha a conexão dele.
    for (const uid of [...usuariosConhecidos.keys()]) {
      if (!idsAgora.has(uid)) fecharConexao(uid);
    }
    usuariosConhecidos.clear();
    for (const [uid, dados] of Object.entries(usuarios)) {
      if (uid === usuario.uid) continue;
      usuariosConhecidos.set(uid, { name: dados.name || "Sem nome" });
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
    li.append(bolinha, nome, rotulo);
    lista.appendChild(li);
  }
}

function marcarFalando(uid, estaFalando) {
  const li = $("usuario-" + uid);
  if (!li) return;
  li.classList.toggle("falando", estaFalando);
  li.querySelector(".rotulo-falando").textContent = estaFalando ? "falando…" : "";
}

// --- Sinalização via Realtime Database ---
function enviarSinal(paraUid, carga) {
  return db.ref(`rooms/${usuario.room}/signals/${paraUid}`).push({
    from: usuario.uid,
    fromName: usuario.name,
    ts: firebase.database.ServerValue.TIMESTAMP,
    ...carga,
  });
}

function escutarSinais() {
  signalsRef = db.ref(`rooms/${usuario.room}/signals/${usuario.uid}`);
  signalsRef.on("child_added", async (snap) => {
    const sinal = snap.val();
    try {
      await processarSinal(sinal);
    } catch (err) {
      console.error(err);
      mostrarErro("Falha na conexão de voz com " + (sinal?.fromName || "um usuário") + ".");
    } finally {
      snap.ref.remove().catch((e) => console.error(e));
    }
  });
}

async function processarSinal(sinal) {
  if (!sinal || !sinal.from || sinal.from === usuario.uid) return;
  if (sinal.type === "offer") await receberOferta(sinal);
  else if (sinal.type === "answer") await receberResposta(sinal);
  else if (sinal.type === "ice") await receberIce(sinal);
}

// --- WebRTC ---
function criarConexao(peerUid) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: STUN_URL }] });
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      enviarSinal(peerUid, { type: "ice", candidate: event.candidate.toJSON() })
        .catch((err) => console.error(err));
    }
  };
  pc.ontrack = (event) => anexarAudioRemoto(peerUid, event.streams[0]);
  if (localStream) localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  peerConnections.set(peerUid, pc);
  return pc;
}

async function iniciarOferta(peerUid) {
  const pc = criarConexao(peerUid);
  const oferta = await pc.createOffer();
  await pc.setLocalDescription(oferta);
  await enviarSinal(peerUid, { type: "offer", sdp: pc.localDescription });
}

async function receberOferta(sinal) {
  let pc = peerConnections.get(sinal.from);
  if (!pc) pc = criarConexao(sinal.from);
  await pc.setRemoteDescription(new RTCSessionDescription(sinal.sdp));
  const resposta = await pc.createAnswer();
  await pc.setLocalDescription(resposta);
  await enviarSinal(sinal.from, { type: "answer", sdp: pc.localDescription });
  await descarregarCandidatosPendentes(sinal.from);
}

async function receberResposta(sinal) {
  const pc = peerConnections.get(sinal.from);
  if (!pc) return;
  await pc.setRemoteDescription(new RTCSessionDescription(sinal.sdp));
  await descarregarCandidatosPendentes(sinal.from);
}

async function receberIce(sinal) {
  const pc = peerConnections.get(sinal.from);
  if (!pc) return;
  if (pc.remoteDescription) {
    await pc.addIceCandidate(new RTCIceCandidate(sinal.candidate));
  } else {
    if (!pendingCandidates.has(sinal.from)) pendingCandidates.set(sinal.from, []);
    pendingCandidates.get(sinal.from).push(sinal.candidate);
  }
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
  audio.srcObject = stream;
  stream.getAudioTracks().forEach((trilha) => {
    trilha.onmute = () => marcarFalando(peerUid, false);
    trilha.onunmute = () => marcarFalando(peerUid, true);
    trilha.onended = () => marcarFalando(peerUid, false);
  });
  $("audios").appendChild(audio);
  remoteAudios.set(peerUid, audio);
  audio.play().catch((err) => console.error(err));
}

function removerAudioRemoto(peerUid) {
  const audio = remoteAudios.get(peerUid);
  if (audio) { audio.srcObject = null; audio.remove(); remoteAudios.delete(peerUid); }
  marcarFalando(peerUid, false);
}

function fecharConexao(peerUid) {
  const pc = peerConnections.get(peerUid);
  if (pc) { pc.close(); peerConnections.delete(peerUid); }
  pendingCandidates.delete(peerUid);
  usuariosConhecidos.delete(peerUid);
  removerAudioRemoto(peerUid);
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

function falar(ligando) {
  if (!localStream || ligando === falando) return;
  falando = ligando;
  localStream.getTracks().forEach((t) => { t.enabled = ligando; });
  $("btn-falar").classList.toggle("falando", ligando);
  $("btn-falar").textContent = ligando ? "🎤 Falando…" : "🎤 Aperte para falar";
}

// --- Ligações de interface ---
$("form-entrar").addEventListener("submit", entrar);
$("btn-sair").addEventListener("click", sair);

$("sala").addEventListener("change", () => {
  const outra = $("sala").value === SALA_OUTRA;
  $("rotulo-sala-personalizada").classList.toggle("oculto", !outra);
  $("sala-personalizada").classList.toggle("oculto", !outra);
  if (outra) $("sala-personalizada").focus();
});

const btnFalar = $("btn-falar");
btnFalar.addEventListener("pointerdown", (e) => { e.preventDefault(); falar(true); });
btnFalar.addEventListener("pointerup", () => falar(false));
btnFalar.addEventListener("pointerleave", () => falar(false));
btnFalar.addEventListener("pointercancel", () => falar(false));
btnFalar.addEventListener("contextmenu", (e) => e.preventDefault());

// Registra o service worker para instalar o site como app (PWA).
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((err) => console.error("SW:", err));
  });
}

conectarAnonimo();
