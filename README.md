# 🎙️ Walking Talking

Walking Talking é um site de **comunicação por voz em tempo real**, estilo **walkie-talkie**, que roda direto no **GitHub Pages**, sem backend próprio.

Você entra com **e-mail e senha**, cria ou entra numa **sala** (aberta ou privada, com senha) e fala usando o botão **“Aperte para falar”** (push-to-talk). Só quem está na mesma sala ouve.

---

## 🚀 Funcionalidades

- ✅ Comunicação por **áudio em tempo real** (WebRTC)
- ✅ Estilo **walkie-talkie (push-to-talk)** — funciona no celular e no PC
- ✅ Login por **e-mail e senha** (Firebase Auth), com criar conta e "Esqueci a senha"
- ✅ **Salas de verdade**: criar sala (nome + senha opcional) ou entrar numa sala pelo nome
- ✅ Salas **privadas com senha** (guardada só como hash SHA-256)
- ✅ "Minhas salas": as salas que você criou ou entrou
- ✅ Lista de usuários online na sala, com indicador de quem está falando
- ✅ Botão do fone de ouvido para falar: 1 toque liga o microfone, outro desliga (Media Session API), com vibração, desligamento automático após 60 s e opção para desativar na tela da sala
- ✅ Instalável como app (PWA) e tema escuro seguindo o sistema
- ✅ Funciona em **desktop e celular**
- ✅ **Diagnóstico visível**: estado da conexão com o servidor de salas sempre na tela, pré-checagem (microfone/WebRTC/HTTPS) e registro de eventos copiável no painel "Diagnóstico da voz" — erro sempre com o próximo passo

## 🛠️ Tecnologias Utilizadas

- **HTML5 / CSS3 / JavaScript**
- **WebRTC** — transmissão de áudio (peer-to-peer, STUN do Google)
- **Firebase Realtime Database** — sinalização, presença e salas
- **Firebase Auth (e-mail/senha)** — contas dos usuários

## 🧭 Como funciona

1. Ao abrir, o site verifica a sessão (login por e-mail/senha).
2. Na tela de salas, você cria uma sala (`rooms/{codigo}/meta`) ou entra numa existente; o índice fica em `users/{uid}/rooms/{codigo}`.
3. Ao entrar na sala, registra presença em `rooms/{codigo}/users/{uid}` (removida ao sair ou fechar).
4. A sinalização WebRTC (oferta/resposta/ICE) passa por `rooms/{codigo}/signals/{uid}` no Realtime Database.
5. Cada par de usuários abre uma `RTCPeerConnection`; o áudio vai direto entre eles.
6. O microfone só transmite enquanto o botão está pressionado — e é pedido logo ao entrar na sala, antes de conectar a voz com os outros, para a conexão já nascer com o áudio. Pelo botão do fone, 1 toque liga e outro desliga; a fala pelo fone desliga sozinha após 60 segundos e pode ser desativada na tela da sala. Toque longo no botão do fone chama o assistente do celular e não chega ao site.
7. Ao lado de cada pessoa na sala aparece o estado da voz ("conectando voz…", "voz conectada" ou "voz falhou"). Se falhar, o app tenta reconectar sozinho. Quando a conexão direta é bloqueada pela rede (ex.: Wi-Fi de um lado, 4G/5G do outro), o áudio é repassado pelo TURN público do OpenRelay (metered.ca), criptografado ponta a ponta — é gratuito e sem garantia, o ideal futuro é um TURN próprio. Sinais de sessões anteriores são ignorados e a fila de sinais é limpa ao sair da sala.

> A senha da sala afasta curiosos, mas não é segurança criptográfica contra um usuário autenticado determinado: as regras do banco permitem leitura a qualquer usuário autenticado.

Site ao vivo: https://david-casimiro.github.io/walkie-talkie/
