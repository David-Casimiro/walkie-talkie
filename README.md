# 🎙️ WalkTalk — Walkie-Talkie Web

WalkTalk é um site de **comunicação por voz em tempo real**, estilo **walkie-talkie**, que roda direto no **GitHub Pages**, sem backend próprio.

Os usuários escolhem um **nome**, entram numa **sala** e falam usando o botão **“Aperte para falar”** (push-to-talk). Só quem está na mesma sala ouve.

---

## 🚀 Funcionalidades

- ✅ Comunicação por **áudio em tempo real** (WebRTC)
- ✅ Estilo **walkie-talkie (push-to-talk)** — funciona no celular e no PC
- ✅ **Salas** independentes (Sala 1, Sala 2 ou outra sala com nome próprio)
- ✅ Lista de usuários online na sala, com indicador de quem está falando
- ✅ Login anônimo no Firebase (sem senha; o nome não identifica o usuário)
- ✅ Instalável como app (PWA) e tema escuro seguindo o sistema
- ✅ Funciona em **desktop e celular**

## 🛠️ Tecnologias Utilizadas

- **HTML5 / CSS3 / JavaScript**
- **WebRTC** — transmissão de áudio (peer-to-peer, STUN do Google)
- **Firebase Realtime Database** — sinalização e presença
- **Firebase Auth (anônimo)** — identificação dos usuários

## 🧭 Como funciona

1. Ao abrir, o site faz login anônimo no Firebase.
2. Ao entrar na sala, registra presença em `rooms/{sala}/users/{uid}` (removida ao sair ou fechar).
3. A sinalização WebRTC (oferta/resposta/ICE) passa por `rooms/{sala}/signals/{uid}` no Realtime Database.
4. Cada par de usuários abre uma `RTCPeerConnection`; o áudio vai direto entre eles.
5. O microfone só transmite enquanto o botão está pressionado.

Site ao vivo: https://david-casimiro.github.io/walkie-talkie/
