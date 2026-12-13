<p align="center"><img src="assets/icon.svg" width="96" height="96" alt="Logo do Walking Talking: onda da voz em cobre sobre grafite, identidade Casium" /></p>

# Walking Talking

Walkie-talkie de voz em tempo real no navegador: entra numa sala, aperta para falar, só quem está na sala ouve. Sem instalar nada, sem backend próprio.

**Site:** https://david-casimiro.github.io/walkie-talkie/

## O problema

Falar por voz com a família/equipe de forma rápida, estilo rádio — sem criar grupo em app de mensagem, sem chamada tocando, sem servidor para manter.

## A solução

Site estático no GitHub Pages: o áudio vai **direto entre os aparelhos (WebRTC, peer-to-peer)** e o Firebase só cuida de login, salas, presença e sinalização.

- Login por e-mail/senha (criar conta e "esqueci a senha").
- **Salas de verdade**: criar (nome + senha opcional) ou entrar pelo nome; "Minhas salas" guarda as suas. Senha de sala guardada só como hash SHA-256.
- **Push-to-talk**: o microfone só transmite com o botão pressionado. Pelo botão do fone de ouvido, 1 toque liga e outro desliga (Media Session API), com vibração e desligamento automático após 60 s.
- Lista de quem está na sala, indicador de quem está falando e estado da voz por pessoa ("conectando voz…", "voz conectada", "voz falhou"), com reconexão automática.
- **Diagnóstico visível**: estado da conexão sempre na tela, pré-checagem (microfone/WebRTC/HTTPS) e registro de eventos copiável no painel "Diagnóstico da voz" — erro sempre com o próximo passo.
- Instalável como app (PWA), tema escuro seguindo o sistema, celular e PC.
- Interface no padrão visual da Casium (grafite + cobre, sem azul) e dos espaços: cartões, chips de estado e etiquetas mono; falando/conectado em verde, alerta em âmbar e erro em vermelho, para o estado nunca se confundir com a marca.

## Como usar

1. Abra o site e crie a conta (ou entre).
2. Crie uma sala ou entre numa existente pelo nome (e senha, se tiver).
3. Permita o microfone, segure **"Aperte para falar"** e fale.

Para rodar a sua cópia: site estático (`index.html`, `script.js`, `style.css`) no GitHub Pages, com um projeto Firebase seu (Authentication e-mail/senha + Realtime Database para sinalização/presença).

## Como funciona (resumo)

1. Ao entrar na sala, o app registra presença no Realtime Database (removida ao sair/fechar).
2. A sinalização WebRTC (oferta/resposta/ICE) passa pelo banco; o áudio, não — vai direto entre os pares.
3. O microfone é pedido logo ao entrar na sala, antes de conectar a voz, para a conexão já nascer com áudio.
4. Quando a rede bloqueia a conexão direta (ex.: Wi-Fi de um lado, 4G/5G do outro), o áudio é repassado por um TURN público, criptografado ponta a ponta.

## Stack

HTML · CSS · JavaScript (sem framework) · WebRTC (STUN do Google + TURN público OpenRelay) · Firebase Authentication · Firebase Realtime Database · GitHub Pages

## O que aprendi

- **WebRTC na prática**: sinalização, ICE, reconexão e o clássico "conectou mas não sai áudio" — que virou diagnóstico na tela em vez de chute.
- **Pedir o microfone na hora certa** muda tudo: conectar a voz antes da permissão gera conexão muda.
- **Limite do navegador**: toque longo no botão do fone chama o assistente do celular e não chega ao site — o desenho do push-to-talk precisou respeitar isso.

## Limitações honestas

- O **TURN público (OpenRelay) é gratuito e sem garantia e ainda não foi verificado** no cenário real Wi-Fi × dados móveis — esse teste cruzado está pendente. O ideal futuro é um TURN próprio.
- A senha da sala afasta curiosos, mas não é segurança criptográfica contra um usuário autenticado determinado: as regras do banco permitem leitura a qualquer usuário autenticado.
- Salas grandes multiplicam conexões peer-to-peer (cada par abre uma conexão) — foi feito para grupos pequenos.
