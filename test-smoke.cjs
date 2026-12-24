/* Walking Talking — smoke test estático (node test-smoke.cjs).
 * Não prova voz entre aparelhos (isso é no celular do David, Wi-Fi ×
 * dados móveis); prova estrutura, estilo Casium + espaços, logo,
 * versão e que nenhum ID/classe de estado se perdeu no redesenho. */
'use strict';
const fs = require('fs');
const path = require('path');

const root = __dirname;
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const html = read('index.html');
const css = read('style.css');
const js = read('script.js');
const sw = read('sw.js');
const icon = read('assets/icon.svg');
const iconMaskable = read('assets/icon-maskable.svg');
const manifest = JSON.parse(read('manifest.webmanifest'));

let passed = 0;
let failed = 0;
function check(name, condition) {
  if (condition) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FALHOU - ${name}`); }
}

/* IDs usados no JS existem no HTML, sem duplicar */
const idsUsed = [...js.matchAll(/\$\("([a-z0-9-]+)"\)/g)].map((m) => m[1]);
const uniqueIds = [...new Set(idsUsed)];
check('todos os IDs do JS existem no HTML',
  uniqueIds.every((id) => html.includes(`id="${id}"`)));
const htmlIds = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
check('nenhum ID duplicado no HTML', new Set(htmlIds).size === htmlIds.length);

/* Telas e fluxos preservados */
for (const tela of ['tela-login', 'tela-salas', 'tela-app']) {
  check(`tela ${tela} presente`, html.includes(`id="${tela}"`));
}
check('botão de falar presente e enorme no CSS',
  html.includes('id="btn-falar"') && /#btn-falar \{[^}]*min-height: 104px/.test(css));
check('diagnóstico + copiar presentes',
  html.includes('id="diagnostico"') && html.includes('id="btn-copiar-diagnostico"'));
check('opção do botão do fone presente', html.includes('id="chk-fone"'));

/* Classes de estado que o JS alterna continuam estilizadas */
for (const classe of ['oculto', 'ativo', 'ok', 'alerta', 'erro', 'falando',
  'item-sala', 'cadeado', 'nome', 'bolinha', 'rotulo-falando', 'rotulo-conexao']) {
  check(`classe .${classe} no CSS`, css.includes('.' + classe));
}
check('falando em verde, distinto de erro/alerta',
  /#btn-falar\.falando \{[^}]*background: var\(--ok\)/.test(css) &&
  css.includes('--ok: #2f7d4f') && css.includes('--danger: #b91c1c'));

/* Tokens Casium + espaços, claro e escuro, sem o verde/azul antigo */
for (const token of ['--bg: #f2f1ee', '--surface: #ffffff', '--accent: #a05e2c',
  '--accent-bright: #c07f3e', '--radius: 14px', '--bg: #131315',
  '--accent: #cf8a4b', '--accent-bright: #e0a05e']) {
  check(`token ${token}`, css.includes(token));
}
check('sem cores do tema antigo', !/#16a34a|#052e16|#f1f5f9|#0f172a/i.test(css + html));
check('sem fonte externa (offline)', !/https?:\/\/[^"')]*\.(css|woff2?)/.test(html + css));
check('tema segue o sistema', css.includes('prefers-color-scheme: dark'));
check('alvos de toque >= 48px', css.includes('min-height: 48px'));
check('foco visível', css.includes(':focus-visible'));
check('marca espaçada + eyebrow mono',
  html.includes('WALKING TALKING') && css.includes('letter-spacing: .24em') &&
  css.includes('"IBM Plex Mono"'));

/* Logo nova grafite + cobre, aplicada em tudo */
check('logo com onda da voz em cobre sobre grafite',
  icon.includes('#c47b3a') && icon.includes('#131315') && !icon.includes('#16a34a'));
check('logo maskable na zona segura', iconMaskable.includes('scale(0.78)'));
check('favicon + apple-touch-icon + og:image',
  html.includes('rel="icon"') && html.includes('apple-touch-icon') &&
  html.includes('og:image'));
check('manifest grafite com any + maskable',
  manifest.theme_color === '#17171a' && manifest.background_color === '#17171a' &&
  manifest.icons.some((i) => i.purpose === 'maskable') &&
  manifest.icons.some((i) => i.purpose === 'any'));
check('theme-color grafite no HTML', html.includes('content="#17171a"'));

/* Versão nova + SW novo (aviso de versão diferente continua valendo) */
check('firebase tenta de novo e mostra motivo', js.includes('iniciarFirebase(1)') && js.includes('err.message'));
check('versão do app subiu', js.includes('VERSAO_APP = "2026-12-24.3"'));
check('aviso de versão antiga preservado', js.includes('versão antiga'));
check('service worker v3 com ícones novos no shell',
  sw.includes('walking-talking-v4') && sw.includes('icon-maskable.svg'));

/* Contraste WCAG dos pares principais */
function luminancia(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contraste(a, b) {
  const [l1, l2] = [luminancia(a), luminancia(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}
const pares = [
  ['texto claro sobre bg claro', '#1d1d20', '#f2f1ee'],
  ['dim claro sobre surface', '#55534e', '#ffffff'],
  ['cobre claro sobre surface', '#a05e2c', '#ffffff'],
  ['on-accent sobre cobre-bright (botão)', '#1c130a', '#c07f3e'],
  ['texto escuro sobre bg escuro', '#ece9e2', '#131315'],
  ['dim escuro sobre surface escura', '#a9a49a', '#1c1c1f'],
  ['cobre escuro sobre surface escura', '#cf8a4b', '#1c1c1f'],
  ['branco sobre verde falando', '#ffffff', '#2f7d4f'],
  ['erro texto sobre erro fundo', '#8c2b1d', '#fdf0ee'],
];
for (const [nome, fg, bg] of pares) {
  const razao = contraste(fg, bg);
  check(`contraste ${nome} ${razao.toFixed(2)}:1 >= 4.5`, razao >= 4.5);
}

console.log(`\n${passed}/${passed + failed} checks`);
process.exit(failed ? 1 : 0);
