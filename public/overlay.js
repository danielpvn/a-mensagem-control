// Overlay do OBS / Telão: caixa da Mensagem (rodapé) e as camadas de Hinos e Bíblia.
import { screenLabel } from './js/shared/hymn-text.js';
import { playerFor, youtubeErrorText } from './js/shared/players.js?v=2.1.30';

const wsUrl = `ws://${window.location.host}`;
const reconnectInterval = 3000;
// Prévia dentro do painel: sem som e sem avisar andamento de vídeo (quem avisa é o OBS)
const PREVIEW = new URLSearchParams(window.location.search).has('preview');
let socket = null;

// DOM Elements
const overlayContainer = document.getElementById('overlay-container');
const overlayBox = document.getElementById('overlay-box');
const overlayTitle = document.getElementById('overlay-title');
const overlayText = document.getElementById('overlay-text');

const ANIMATION_CLASSES = ['anim-slide-up', 'anim-slide-side', 'anim-slide-down', 'anim-fade', 'anim-fade-slow', 'anim-clip-reveal', 'anim-zoom-in', 'anim-blur', 'anim-none'];

// Tempo de saída de cada transição antes de trocar o texto
function transitionTimeout(animationType) {
  if (animationType === 'none') return 0;
  if (animationType === 'fade-slow') return 600;
  if (animationType === 'blur') return 350;
  return 300;
}

// Tempo escolhido em segundos; 0 (ou o antigo "Sem transição" na lista de efeitos) = nenhuma
const transitionSeconds = (s) => s.animationType === 'none' ? 0 : Math.max(0, Number(s.transitionTime ?? 0.4) || 0);
// Duração escolhida em relação à padrão de 0,4 s
const speedOf = (s) => Math.min(5, Math.max(0.25, transitionSeconds(s) / 0.4));
// Onde a transição vale: 'all', 'inout' (só ao entrar e sair) ou 'between' (só na troca de parágrafo/estrofe/versículo)
const scopeOf = (s) => ['inout', 'between'].includes(s.transitionScope) ? s.transitionScope : 'all';

// Faz a mudança na hora, sem a transição do CSS
function instantly(el, change) {
  el.style.transition = 'none';
  change();
  void el.offsetWidth;
  el.style.transition = '';
}

function outlineShadow(color, size) {
  return `-${size}px -${size}px 0 ${color}, ${size}px -${size}px 0 ${color}, -${size}px ${size}px 0 ${color}, ${size}px ${size}px 0 ${color}, 0px 2px 4px rgba(0,0,0,0.5)`;
}

function hexToRgba(hex, alpha) {
  const h = String(hex || '#000000');
  return `rgba(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)}, ${alpha})`;
}

// Os JPG de rodapé da biblioteca têm preto em volta da faixa: na tela vai a versão com o preto
// transparente, para as pessoas aparecerem em cima e embaixo dela.
const FOOTER_IMAGES = {
  '/backgrounds/hinos_rodape_padrao.jpg': '/img/rodape-hinos-3.webp',
  '/backgrounds/biblia_rodape_padrao.jpg': '/img/rodape-biblia-3.webp'
};

// Fundo das camadas de tela: cor, degradê (linear ou circular) ou imagem com uma cor por cima.
// A vinheta escurece de leve as bordas e destaca o texto.
function backgroundFor(s, fallbackColor) {
  const mode = s.bgMode || (s.bgImage ? 'image' : 'color');
  const color = s.bgColor || fallbackColor;
  let css = color;
  if (mode === 'glass') {
    // Vidro: reflexo de luz na diagonal por cima de um tom bem transparente (a borda e o brilho vêm do CSS .glass)
    css = `linear-gradient(135deg, rgba(255,255,255,0.30) 0%, rgba(255,255,255,0.08) 35%, rgba(255,255,255,0) 58%, rgba(255,255,255,0.14) 100%), linear-gradient(${color}, ${color})`;
  } else if (mode === 'image' && s.bgImage) {
    css = `linear-gradient(${color}, ${color}), url("${FOOTER_IMAGES[s.bgImage] || s.bgImage}") center / cover no-repeat`;
  } else if (mode === 'gradient') {
    const alpha = s.gradientOpacity ?? 1;
    const from = hexToRgba(s.gradientFrom || '#0f2027', alpha);
    const to = hexToRgba(s.gradientTo || '#2c5364', alpha);
    css = s.gradientKind === 'radial'
      ? `radial-gradient(circle at 50% 38%, ${from}, ${to} 75%)`
      : `linear-gradient(${s.gradientAngle ?? 135}deg, ${from}, ${to})`;
  }
  const animate = mode === 'gradient' && !!s.gradientAnimate;
  // O movimento estica só o degradê (a vinheta fica parada do tamanho da tela)
  let size = animate ? '220% 220%' : '';
  if (s.bgVignette) {
    css = `radial-gradient(ellipse at center, rgba(0,0,0,0) 55%, rgba(0,0,0,0.5) 100%), ${css}`;
    if (animate) size = `100% 100%, ${size}`;
  }
  return { css, size, animate, glass: mode === 'glass' };
}

// ================= Mensagem =================

let styleConfig = {};
let activeSermonTitle = '';
let currentParagraphNumber = null;
let currentParagraphText = '';
let isCleared = true;

// Update text content with nice out-and-in animation
function updateContent(useTransition = true) {
  const scope = scopeOf(styleConfig || {});
  if (isCleared) {
    const hide = () => overlayBox.classList.add('hidden');
    if (scope === 'between') instantly(overlayBox, hide); else hide();
    return;
  }

  const showTitle = styleConfig.showTitle !== false;
  const showNum = styleConfig.showParagraphNumber !== false;
  let titleStr = '';

  if (activeSermonTitle && showTitle && showNum && currentParagraphNumber) {
    titleStr = `${activeSermonTitle} - Parágrafo ${currentParagraphNumber}`;
  } else if (activeSermonTitle && showTitle) {
    titleStr = activeSermonTitle;
  } else if (showNum && currentParagraphNumber) {
    titleStr = `Parágrafo ${currentParagraphNumber}`;
  }

  const render = () => {
    if (isCleared) return; // a tela foi limpa no meio da troca
    overlayTitle.textContent = titleStr;
    overlayText.textContent = currentParagraphText;
    overlayTitle.style.display = titleStr ? 'block' : 'none';
    overlayBox.classList.remove('hidden');
  };

  const visible = !overlayBox.classList.contains('hidden');
  if (useTransition && visible && scope !== 'inout') {
    // Já visível: esconde, troca o texto e mostra de novo para uma transição suave
    overlayBox.classList.add('hidden');
    setTimeout(render, transitionTimeout(messageAnimation()) * speedOf(styleConfig));
  } else if (useTransition && !visible && scope === 'between') {
    // Transição só entre parágrafos: entra na hora
    instantly(overlayBox, render);
  } else {
    render();
  }
}

// Apply styles dynamically
function applyStyles() {
  if (!styleConfig) return;

  overlayBox.style.fontFamily = styleConfig.fontFamily;
  overlayText.style.fontSize = styleConfig.fontSize;
  overlayTitle.style.fontSize = styleConfig.titleSize || '0.85rem';
  overlayBox.style.textAlign = styleConfig.alignment === 'center' ? 'center' : 'left';

  overlayText.style.color = styleConfig.textColor;
  overlayTitle.style.color = styleConfig.accentColor;
  overlayBox.style.borderColor = styleConfig.accentColor;

  if (styleConfig.textOutline) {
    const oColor = styleConfig.outlineColor || '#000000';
    overlayText.style.textShadow = outlineShadow(oColor, 1.5);
    overlayTitle.style.textShadow = outlineShadow(oColor, 1);
  } else {
    overlayText.style.textShadow = 'none';
    overlayTitle.style.textShadow = 'none';
  }

  if (styleConfig.telaoMode) {
    overlayContainer.classList.add('telao-mode');
    overlayBox.classList.remove('glass');
    overlayBox.style.background = '#000000';
  } else {
    overlayContainer.classList.remove('telao-mode');
    // Cor com transparência, degradê ou imagem (o mesmo editor de fundo dos hinos)
    const bg = backgroundFor(styleConfig, 'rgba(10, 15, 30, 0.85)');
    overlayBox.style.background = bg.css;
    overlayBox.style.backgroundSize = bg.size;
    overlayBox.classList.toggle('bg-animated', bg.animate);
    overlayBox.classList.toggle('glass', bg.glass);
  }

  overlayBox.classList.remove(...ANIMATION_CLASSES);
  overlayBox.classList.add(`anim-${messageAnimation()}`);
  overlayBox.style.setProperty('--anim-speed', speedOf(styleConfig));

  if (!isCleared) {
    updateContent(false);
  }
}

// Efeito da Mensagem; com tempo 0 vira "sem transição"
function messageAnimation() {
  return transitionSeconds(styleConfig) === 0 ? 'none' : (styleConfig.animationType || 'slide-up');
}

// ================= Camadas de tela (Hinos e Bíblia) =================
// Tela cheia ou faixa embaixo, fundo em cor (com transparência) ou imagem, texto que
// diminui sozinho para caber e transição só no texto (o fundo não pisca na troca).

function createScreenLayer(prefix, { content, look }) {
  const layer = document.getElementById(`${prefix}-layer`);
  const box = document.getElementById(`${prefix}-box`);
  const title = document.getElementById(`${prefix}-title`);
  const text = document.getElementById(`${prefix}-text`);
  const label = document.getElementById(`${prefix}-label`);
  let styles = {};
  let state = null;
  let shownKey = null;

  const isLower = () => look(styles).layout === 'lower-third';

  // Diminui a letra até caber na área (estrofe ou versículo longo não pode sair da tela)
  function fitText(baseSize) {
    const atBottom = !isLower() && look(styles).position === 'bottom';
    const maxHeight = window.innerHeight * (isLower() ? 0.3 : atBottom ? 0.26 : 0.7);
    const maxWidth = text.parentElement.clientWidth;
    let size = baseSize;
    text.style.fontSize = `${size}rem`;
    for (let i = 0; i < 16 && (text.scrollHeight > maxHeight || text.scrollWidth > maxWidth + 1); i++) {
      size *= 0.92;
      text.style.fontSize = `${size}rem`;
    }
  }

  function setLine(el, value) {
    el.textContent = value || '';
    // Na tela cheia a linha só fica invisível (o texto não pula de lugar); na faixa ela sai de vez
    el.style.visibility = value ? 'visible' : 'hidden';
    el.style.display = !value && isLower() ? 'none' : '';
  }

  function render(slide) {
    const c = content(state, slide, styles);
    setLine(title, c.title);
    setLine(label, c.label);
    text.textContent = c.text;
    // Coro com cor própria (se o operador escolheu); o resto usa a cor da letra
    text.style.color = c.color || look(styles).textColor;
    fitText(parseFloat(look(styles).fontSize) || 4);
  }

  function currentSlide() {
    return state && !state.isCleared ? state.slides[state.slideIndex] : null;
  }

  function update(useTransition) {
    const slide = currentSlide();
    if (!slide) {
      layer.classList.add('hidden');
      shownKey = null;
      return;
    }
    const key = `${content(state, slide, styles).key}:${state.slideIndex}:${slide.text}`;
    if (layer.classList.contains('hidden') || !useTransition) {
      render(slide);
      box.classList.remove('hidden');
      layer.classList.remove('hidden');
    } else if (key !== shownKey && look(styles).scope === 'inout') {
      // Transição só ao entrar e sair: troca a tela na hora
      render(slide);
      box.classList.remove('hidden');
    } else if (key !== shownKey) {
      // Troca de tela: o fundo fica, só o texto faz a transição
      box.classList.add('hidden');
      setTimeout(() => {
        render(slide);
        box.classList.remove('hidden');
      }, transitionTimeout(look(styles).animationType) * look(styles).speed);
    }
    shownKey = key;
  }

  function applyStyles() {
    const l = look(styles);
    const lower = l.layout === 'lower-third';
    layer.classList.toggle('layout-lower', lower);
    layer.classList.toggle('layout-full', !lower);
    layer.classList.toggle('text-bottom', !lower && l.position === 'bottom');
    // Velocidade da transição: multiplica todas as durações do CSS
    layer.style.setProperty('--anim-speed', l.speed);

    // Fundo: na tela cheia cobre a tela toda; na faixa, só a caixa
    // Na faixa o fundo vai numa camada atrás do texto (::before), para a transparência não apagar a letra
    if (lower) {
      layer.style.background = 'transparent';
      layer.classList.remove('bg-animated');
      box.style.background = 'transparent';
      box.style.setProperty('--band-bg', l.background.css);
      box.style.setProperty('--band-size', l.background.size || 'auto');
      box.style.setProperty('--band-opacity', 1 - Math.min(100, Math.max(0, Number(styles.bandTransparency) || 0)) / 100);
      box.classList.toggle('band-animated', l.background.animate);
      box.classList.toggle('glass', l.background.glass);
    } else {
      layer.style.background = l.background.css;
      layer.style.backgroundSize = l.background.size || '';
      layer.classList.toggle('bg-animated', l.background.animate);
      box.style.background = 'transparent';
      box.classList.remove('band-animated', 'glass');
    }

    box.style.fontFamily = l.fontFamily;
    box.style.borderColor = l.accentColor;
    text.style.color = l.textColor;
    text.style.fontWeight = l.fontWeight;
    text.style.textAlign = l.textAlign;
    text.style.textAlignLast = l.textAlign === 'justify' ? 'center' : '';
    text.style.textTransform = l.uppercase ? 'uppercase' : 'none';
    text.style.textShadow = l.textShadow;
    [title, label].forEach(el => {
      el.style.color = l.accentColor;
      el.style.fontSize = l.titleSize;
    });

    box.classList.remove(...ANIMATION_CLASSES);
    box.classList.add(`anim-${l.animationType || 'fade'}`);
    // Sem transição: o fundo da tela cheia também aparece e some na hora
    layer.classList.toggle('no-anim', l.animationType === 'none');
    // Transição só entre as telas: a camada entra e sai na hora
    layer.classList.toggle('no-fade', l.scope === 'between');

    const slide = currentSlide();
    if (slide) render(slide);
  }

  return {
    setStyles(next) {
      styles = { ...styles, ...next };
      applyStyles();
    },
    setState(next, useTransition) {
      state = next || null;
      update(useTransition);
    }
  };
}

const hymnLayer = createScreenLayer('hymn', {
  content(hymn, slide, styles) {
    const showTitle = styles.showTitle !== false && hymn.title;
    const showNumber = styles.showNumber !== false && hymn.number;
    const name = showTitle ? (showNumber ? `${hymn.number} · ${hymn.title}` : hymn.title) : '';
    const label = styles.showLabel !== false && styles.layout !== 'lower-third' ? screenLabel(slide) : '';
    // Texto embaixo (imagem com faixa no rodapé): nome e estrofe numa linha só, embaixo da letra,
    // para tudo ficar dentro da faixa
    const color = styles.chorusColorOn && slide.kind === 'chorus' ? styles.chorusColor : null;
    if (styles.layout !== 'lower-third' && styles.position === 'bottom') {
      return { key: hymn.id, title: '', label: [name, label].filter(Boolean).join(' · '), text: slide.text, color };
    }
    return { key: hymn.id, title: name, label, text: slide.text, color };
  },
  look: (s) => ({
    layout: s.layout,
    fontFamily: s.fontFamily,
    fontSize: s.fontSize || '4.2rem',
    fontWeight: 600,
    textColor: s.textColor,
    accentColor: s.accentColor,
    titleSize: s.titleSize || '1.25rem',
    textAlign: 'center',
    uppercase: s.uppercase,
    textShadow: s.textOutline ? outlineShadow(s.outlineColor || '#000000', 2) : '0 3px 10px rgba(0,0,0,0.45)',
    background: backgroundFor(s, 'rgba(5, 8, 20, 0.9)'),
    position: s.position,
    animationType: transitionSeconds(s) === 0 ? 'none' : s.animationType,
    speed: speedOf(s),
    scope: scopeOf(s)
  })
});

const bibleLayer = createScreenLayer('bible', {
  content(b, slide, styles) {
    let ref = '';
    if (styles.showRef !== false) {
      ref = `${b.bookName} ${b.chapter}:${slide.verse}`;
      if (styles.showVersion) ref += ' (ACF)';
    }
    const top = styles.refPosition === 'top';
    return { key: `${b.book}:${b.chapter}`, title: top ? ref : '', label: top ? '' : ref, text: slide.text };
  },
  look: (s) => ({
    layout: s.layout,
    fontFamily: s.fontFamily,
    fontSize: s.fontSize || '4.4rem',
    fontWeight: s.bold === false ? 400 : 700,
    textColor: s.textColor,
    accentColor: s.refColor,
    titleSize: s.refSize || '1.8rem',
    textAlign: s.textAlign || 'center',
    uppercase: false,
    textShadow: s.textShadow === false ? 'none' : '0 4px 14px rgba(0,0,0,0.6)',
    background: backgroundFor(s, 'rgba(0, 0, 0, 1)'),
    position: s.position,
    animationType: transitionSeconds(s) === 0 ? 'none' : s.animationType,
    speed: speedOf(s),
    scope: scopeOf(s)
  })
});

// ================= Mídia (imagens, vídeos e YouTube em tela cheia) =================
// Duas "gavetas" sobrepostas: o item novo carrega escondido na outra gaveta e só então
// faz a transição, para nunca aparecer tela piscando ou carregando.

const mediaLayer = document.getElementById('media-layer');
const mediaSlots = [document.getElementById('media-slot-a'), document.getElementById('media-slot-b')];
let mediaStyles = {};
let mediaShown = null;      // { key, token, seekId, start, loop, slot, el, player }
let mediaRequest = 0;       // ignora carregamentos que ficaram velhos
let lastPlayback = {};
let lastProgress = null;    // último tempo que o OBS mandou (as prévias escondidas usam para voltar no ponto certo)

// Prévia do painel numa aba que não está aberta: não toca o vídeo. Eram até 5 prévias escondidas
// lendo o mesmo arquivo junto com o OBS, e na primeira vez isso fazia o vídeo engasgar.
const previewHidden = () => PREVIEW && !!window.frameElement && window.frameElement.getClientRects().length === 0;

const mediaDuration = () => Math.max(0, Number(mediaStyles.duration ?? 0.6));
// Tempo da transição da mídia: 0 no corte seco; o "Onde usar" zera a entrada/saída ou a troca entre mídias
function mediaMs(entering) {
  if (mediaStyles.transition === 'cut') return 0;
  const scope = mediaStyles.scope || 'all';
  if (entering && scope === 'between') return 0;
  if (!entering && scope === 'inout') return 0;
  return mediaDuration() * 1000;
}
// O som sai aqui (OBS) a não ser que o operador tenha escolhido o computador do app.
// A prévia do painel nunca toca som.
const soundHere = () => !PREVIEW && (mediaStyles.audioOutput || 'obs') !== 'app';
const itemKey = (item) => `${item.type}:${item.url}`;

function sendProgress(payload) {
  if (PREVIEW || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'media-progress', payload }));
}

// ---------- Agendamentos (som, som com imagem e vídeo) ----------
// `state.soundNow` diz o que está tocando. O OBS (sem ?preview) toca o arquivo, mudo quando o som sai
// "Neste computador", só para saber quando acaba e avisar "sound-ended"; o servidor passa para o próximo.
// A imagem/vídeo entra na outra gaveta e troca com a transição da playlist.
const schedSlots = [...document.querySelectorAll('#sched-layer .sched-slot')];
const schedBlack = document.getElementById('sched-black');
let schedShown = null;   // { id, slot, item }
let schedRequest = 0;

function schedSendEnded(id) {
  if (PREVIEW || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: 'sound-ended', payload: { id } }));
}

function schedStopMedia(slot) {
  const media = slot.media;
  slot.media = null;
  if (!media) return;
  media.onended = null;
  media.onerror = null;
  media.pause();
  media.removeAttribute('src');
  media.load();
}

function schedClear(slot) {
  schedStopMedia(slot);
  clearTimeout(slot.clearTimer);
  slot.getAnimations().forEach(a => a.cancel());
  slot.innerHTML = '';
  slot.style.opacity = '0';
  slot.style.transform = '';
}

// Vai de `from` para `to`; o estado final fica no style (a animação só segura o começo durante o atraso)
function tween(el, from, to, ms, delay = 0) {
  el.getAnimations().forEach(a => a.cancel());
  Object.assign(el.style, to);
  if (ms > 0) el.animate([from, to], { duration: ms, delay, fill: 'backwards', easing: 'ease-in-out' });
}

function blackTo(opacity, ms, delay = 0) {
  const current = getComputedStyle(schedBlack).opacity;
  tween(schedBlack, { opacity: current }, { opacity: String(opacity) }, ms, delay);
}

// Troca a gaveta velha pela nova; devolve quanto esperar para começar a tocar (ms)
function schedTransition(oldSlot, slot, kind, seconds) {
  const ms = kind === 'none' ? 0 : Math.max(0, Number(seconds) || 0) * 1000;
  const half = ms / 2;
  if (oldSlot) {
    if (oldSlot.media) oldSlot.media.pause();
    clearTimeout(oldSlot.clearTimer);
    oldSlot.clearTimer = setTimeout(() => { if (!schedShown || schedShown.slot !== oldSlot) schedClear(oldSlot); }, ms + 80);
  }
  const shown = { opacity: '1', transform: 'none' };
  if (kind === 'black') {
    blackTo(1, half);
    if (oldSlot) tween(oldSlot, { opacity: '1' }, { opacity: '0' }, half);
    tween(slot, { opacity: '0', transform: 'none' }, shown, half, half);
    return half;
  }
  blackTo(0, ms);
  if (kind === 'slide') {
    if (oldSlot) tween(oldSlot, { transform: 'translateX(0)' }, { transform: 'translateX(-100%)' }, ms);
    tween(slot, { opacity: '1', transform: 'translateX(100%)' }, { opacity: '1', transform: 'translateX(0)' }, ms);
  } else if (kind === 'zoom') {
    if (oldSlot) tween(oldSlot, { opacity: '1' }, { opacity: '0' }, ms);
    tween(slot, { opacity: '0', transform: 'scale(1.12)' }, shown, ms);
  } else {
    if (oldSlot) tween(oldSlot, { opacity: '1' }, { opacity: '0' }, ms);
    tween(slot, { opacity: '0', transform: 'none' }, shown, ms);
  }
  return 0;
}

function schedPlay(media, id) {
  media.play().catch(() => {
    // Navegador que não deixa tocar com som sozinho: tenta mudo (o vídeo aparece e o fim é avisado)
    if (media.muted) { schedSendEnded(id); return; }
    media.muted = true;
    media.play().catch(() => schedSendEnded(id));
  });
}

function schedIn(item, joining) {
  const req = ++schedRequest;
  const oldSlot = schedShown ? schedShown.slot : null;
  const slot = schedSlots.find(s => s !== oldSlot);
  schedClear(slot);
  schedShown = { id: item.id, slot, item };
  // Entrou no meio (OBS abriu ou recarregou): continua de onde está
  const offset = joining ? Math.max(0, (Date.now() - Number(item.startedAt || 0)) / 1000) : 0;
  const src = offset > 1 ? `${item.url}#t=${offset.toFixed(1)}` : item.url;
  let media = null;
  let visual = null;
  if (item.kind === 'video') {
    media = visual = document.createElement('video');
    media.playsInline = true;
    media.preload = 'auto';
  } else {
    if (item.image) {
      visual = new Image();
      visual.alt = '';
      visual.src = item.image;
    }
    if (!PREVIEW) media = new Audio();
  }
  if (media) {
    media.muted = PREVIEW || item.output !== 'obs';
    media.volume = Math.min(1, Math.max(0, Number(item.volume ?? 1)));
    media.onended = () => schedSendEnded(item.id);
    media.onerror = () => schedSendEnded(item.id);
    media.src = src;
    slot.media = media;
  }
  if (visual) slot.appendChild(visual);
  // Só troca quando a imagem/vídeo já carregou (nunca aparece tela carregando)
  const ready = new Promise(resolve => {
    setTimeout(resolve, 4000);
    if (item.kind === 'video') {
      media.addEventListener('loadeddata', resolve, { once: true });
      media.addEventListener('error', resolve, { once: true });
    } else if (visual && !visual.complete) {
      visual.onload = resolve;
      visual.onerror = resolve;
    } else {
      resolve();
    }
  });
  ready.then(() => {
    if (req !== schedRequest) return;
    const wait = schedTransition(oldSlot, slot, joining ? 'none' : item.transition, item.transitionTime);
    if (media) setTimeout(() => { if (req === schedRequest) schedPlay(media, item.id); }, wait);
  });
}

function schedOut() {
  const shown = schedShown;
  schedShown = null;
  schedRequest++;
  const kind = shown.item.transition;
  const ms = kind === 'none' ? 0 : Math.max(0, Number(shown.item.transitionTime) || 0) * 1000;
  schedStopMedia(shown.slot);
  if (kind === 'black') {
    tween(shown.slot, { opacity: '1' }, { opacity: '0' }, ms / 2);
    blackTo(0, ms / 2, ms / 2);
  } else {
    tween(shown.slot, { opacity: getComputedStyle(shown.slot).opacity }, { opacity: '0' }, ms);
    blackTo(0, ms);
  }
  clearTimeout(shown.slot.clearTimer);
  shown.slot.clearTimer = setTimeout(() => { if (!schedShown || schedShown.slot !== shown.slot) schedClear(shown.slot); }, ms + 80);
}

function updateSchedule(state, joining) {
  const item = state.soundNow;
  if (!item) {
    if (schedShown) schedOut();
    return;
  }
  if (schedShown && schedShown.id === item.id) return;
  schedIn(item, joining);
}

// Andamento do vídeo no ar, para o painel (barra de tempo e som sincronizado)
setInterval(() => {
  const shown = mediaShown;
  if (!shown || !shown.player) return;
  sendProgress({ token: shown.token, currentTime: shown.player.time(), duration: shown.player.duration(), paused: shown.player.paused(), ended: false });
}, 500);

function stopSlot(slot) {
  if (slot.player) slot.player.destroy();
  slot.player = null;
  slot.innerHTML = '';
}

// Zoom: aproxima no ponto escolhido (x/y em %) deixando ele no centro da tela.
// Primeiro desloca o ponto para o centro, depois aumenta a partir do centro.
function zoomTransform(zoom) {
  const z = zoom || { scale: 1, x: 50, y: 50 };
  if (!z.scale || z.scale <= 1) return 'none';
  return `scale(${z.scale}) translate(${50 - z.x}%, ${50 - z.y}%)`;
}

function applyZoom(el, zoom, animate) {
  if (!el) return;
  el.style.transition = animate ? 'transform 0.8s cubic-bezier(0.45, 0, 0.25, 1)' : 'none';
  el.style.transform = zoomTransform(zoom);
}

// Tocar/pausar, som, repetir, recomeçar (do ponto de início) e pulos pedidos pelo painel
function applyPlayback(shown, playback, restart) {
  const player = shown && shown.player;
  if (!player) return;
  shown.start = playback.start || 0;
  shown.loop = !!playback.loop;
  player.setMuted(!soundHere() || !!playback.muted);
  player.setVolume(playback.volume ?? 1);
  if (restart) player.seek(shown.start);
  const seekId = playback.seek ? playback.seek.id : 0;
  if (seekId !== shown.seekId) {
    shown.seekId = seekId;
    if (!restart) player.seek(playback.seek.time);
  }
  if (playback.playing && !previewHidden()) player.play();
  else player.pause();
}

// Prévias: a aba ficou visível com o vídeo no ar -> volta a tocar no ponto do OBS; escondeu -> pausa
if (PREVIEW) {
  let wasHidden = previewHidden();
  setInterval(() => {
    const hidden = previewHidden();
    if (hidden === wasHidden) return;
    wasHidden = hidden;
    const player = mediaShown && mediaShown.player;
    if (!player) return;
    if (hidden) {
      player.pause();
    } else if (lastPlayback.playing) {
      if (lastProgress && lastProgress.token === mediaShown.token && !lastProgress.paused) {
        player.seek(lastProgress.currentTime + (Date.now() - lastProgress.at) / 1000);
      }
      player.play();
    }
  }, 700);
}

function createMediaElement(item, playback, token) {
  if (item.type === 'image') {
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = '';
    return { el: img, player: null, ready: img.decode().catch(() => {}) };
  }
  const player = playerFor(item, PREVIEW
    ? { start: playback.start || 0, muted: true, preload: previewHidden() ? 'metadata' : 'auto' }
    : { start: playback.start || 0, muted: true, bufferSeconds: 3 });
  player.onEnded(() => {
    const shown = mediaShown;
    if (!shown || shown.player !== player) return;
    // Repetir volta para o ponto de início escolhido (não para o zero)
    if (shown.loop) {
      player.seek(shown.start);
      player.play();
      return;
    }
    sendProgress({ token, currentTime: player.duration(), duration: player.duration(), paused: true, ended: true });
  });
  player.onError((code) => sendProgress({ token, error: item.type === 'youtube' ? youtubeErrorText(code) : 'Não foi possível tocar este vídeo.' }));
  return { el: player.el, player, ready: player.ready };
}

// Fundo desfocado atrás da mídia (modo "Inteira com fundo desfocado"): a própria foto ampliada
// e desfocada preenche as laterais. No vídeo, usa um quadro do começo (fica parado); no YouTube, a capa.
function createBackdrop(item, el) {
  const backdrop = document.createElement('div');
  backdrop.className = 'media-backdrop';
  if (item.type === 'image') {
    backdrop.style.backgroundImage = `url("${item.url}")`;
  } else if (item.type === 'youtube') {
    backdrop.style.backgroundImage = `url("${item.thumb}")`;
  } else {
    el.addEventListener('loadeddata', () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = 54;
        canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height);
        backdrop.style.backgroundImage = `url("${canvas.toDataURL('image/jpeg', 0.7)}")`;
      } catch (err) {
        // sem fundo desfocado: fica a cor das bordas
      }
    }, { once: true });
  }
  return backdrop;
}

function setSlotStyle(slot, { opacity, transform, transition }) {
  slot.style.transition = transition || 'none';
  slot.style.opacity = opacity;
  slot.style.transform = transform || 'none';
}

function hideMediaLayer() {
  if (!mediaShown) return;
  const leaving = mediaShown;
  mediaShown = null;
  const ms = mediaMs(true);
  mediaLayer.style.transition = `opacity ${ms}ms ease`;
  mediaLayer.classList.add('hidden');
  if (leaving.player) leaving.player.pause();
  setTimeout(() => { if (!mediaShown || mediaShown.slot !== leaving.slot) stopSlot(leaving.slot); }, ms + 50);
}

async function updateMedia(m) {
  const item = m && !m.isCleared ? m.items[m.index] : null;
  lastPlayback = (m && m.playback) || {};
  if (!item) {
    hideMediaLayer();
    return;
  }

  const playback = lastPlayback;
  // Mesmo item no ar: só aplica tocar/pausar/som/pulo (ou recomeça se mandou de novo)
  if (mediaShown && mediaShown.key === itemKey(item)) {
    const restart = mediaShown.token !== playback.token;
    mediaShown.token = playback.token;
    applyPlayback(mediaShown, playback, restart);
    applyZoom(mediaShown.el, m.zoom, true); // zoom ao vivo, com movimento suave
    return;
  }

  const request = ++mediaRequest;
  const incoming = mediaShown && mediaShown.slot === mediaSlots[0] ? mediaSlots[1] : mediaSlots[0];
  const outgoing = mediaShown;
  stopSlot(incoming);
  const { el, player, ready } = createMediaElement(item, playback, playback.token);
  incoming.player = player;
  setSlotStyle(incoming, { opacity: 0 });
  applyZoom(el, m.zoom, false); // já entra com o zoom preparado
  incoming.append(createBackdrop(item, el), el);
  await ready;
  if (request !== mediaRequest) {
    stopSlot(incoming);
    return;
  }

  const type = mediaStyles.transition || 'crossfade';
  const layerWasHidden = mediaLayer.classList.contains('hidden');
  const ms = mediaMs(layerWasHidden);
  mediaShown = { key: itemKey(item), token: playback.token, seekId: playback.seek ? playback.seek.id : 0, slot: incoming, el, player };
  applyPlayback(mediaShown, lastPlayback, false);
  if (outgoing && outgoing.player) outgoing.player.pause();

  incoming.style.zIndex = 2;
  if (outgoing) outgoing.slot.style.zIndex = 1;

  if (layerWasHidden) {
    // Entrando do nada: a camada inteira aparece com a transição
    setSlotStyle(incoming, { opacity: 1 });
    mediaLayer.style.transition = `opacity ${ms}ms ease`;
    mediaLayer.classList.remove('hidden');
  } else if (type === 'fade-black') {
    if (outgoing) setSlotStyle(outgoing.slot, { opacity: 0, transition: `opacity ${ms / 2}ms ease` });
    setTimeout(() => setSlotStyle(incoming, { opacity: 1, transition: `opacity ${ms / 2}ms ease` }), ms / 2);
  } else if (type === 'slide') {
    setSlotStyle(incoming, { opacity: 1, transform: 'translateX(100%)' });
    incoming.offsetWidth; // aplica a posição inicial antes de animar
    const t = `transform ${ms}ms cubic-bezier(0.65, 0, 0.35, 1)`;
    setSlotStyle(incoming, { opacity: 1, transform: 'translateX(0)', transition: t });
    if (outgoing) setSlotStyle(outgoing.slot, { opacity: 1, transform: 'translateX(-100%)', transition: t });
  } else if (type === 'zoom') {
    setSlotStyle(incoming, { opacity: 0, transform: 'scale(1.08)' });
    incoming.offsetWidth;
    setSlotStyle(incoming, { opacity: 1, transform: 'scale(1)', transition: `opacity ${ms}ms ease, transform ${ms}ms ease` });
    if (outgoing) setSlotStyle(outgoing.slot, { opacity: 0, transition: `opacity ${ms}ms ease` });
  } else {
    // crossfade (e corte seco com 0ms)
    incoming.offsetWidth;
    setSlotStyle(incoming, { opacity: 1, transition: `opacity ${ms}ms ease` });
    if (outgoing) setSlotStyle(outgoing.slot, { opacity: 0, transition: `opacity ${ms}ms ease` });
  }

  if (outgoing) {
    setTimeout(() => {
      if (mediaShown && mediaShown.slot !== outgoing.slot) stopSlot(outgoing.slot);
    }, ms + 80);
  }
}

function applyMediaStyles() {
  const fit = mediaStyles.fit || 'blur';
  mediaLayer.style.background = mediaStyles.bgColor || '#000000';
  mediaLayer.classList.toggle('fit-cover', fit === 'cover');
  mediaLayer.classList.toggle('fit-blur', fit === 'blur');
  // Ao preencher a tela, qual parte da foto aparece (em cima = não corta a cabeça)
  const focus = { top: 'center top', center: 'center center', bottom: 'center bottom' }[mediaStyles.focus] || 'center center';
  mediaLayer.style.setProperty('--media-focus', focus);
  // Trocou onde o som sai: liga/desliga o som do vídeo no ar na hora
  if (mediaShown && mediaShown.player) mediaShown.player.setMuted(!soundHere() || !!lastPlayback.muted);
}

// ================= Nome do pregador (lower third) =================

const ltLayer = document.getElementById('lt-layer');
const ltName = document.getElementById('lt-name');
const ltSubtitle = document.getElementById('lt-subtitle');
let ltStyles = {};
let specialStyles = {};  // louvor especial: mesma faixa, visual próprio
let ltKind = 'preacher'; // qual visual está aplicado na faixa agora
let ltState = null;

function applyLowerThirdStyles() {
  const s = ltKind === 'special' ? specialStyles : ltStyles;
  ltLayer.className = ltLayer.className
    .split(' ')
    .filter(c => !c.startsWith('pos-') && !c.startsWith('anchor-') && !c.startsWith('look-') && !c.startsWith('lt-anim-'))
    .join(' ');
  // Velocidade 0 = sem transição (aparece e some na hora)
  const speed = Math.max(0, Number(s.speed ?? 1) || 0);
  const animation = speed === 0 ? 'none' : (s.animation || 'slide');
  ltLayer.classList.add(`pos-${s.position || 'bottom-left'}`, `look-${s.look || 'modern'}`, `lt-anim-${animation}`);
  if (s.position === 'custom') setLtPlace(s);
  ltLayer.style.setProperty('--lt-scale', s.scale || 1);
  ltLayer.style.setProperty('--lt-name-size', s.nameSize || 1);
  ltLayer.style.setProperty('--lt-sub-size', s.subtitleSize || 1);
  ltLayer.style.setProperty('--lt-speed', speed || 1);
  ltLayer.style.setProperty('--lt-name', s.nameColor || '#ffffff');
  ltLayer.style.setProperty('--lt-subtitle', s.subtitleColor || '#cbd5e1');
  ltLayer.style.setProperty('--lt-accent', s.accentColor || '#3b82f6');
  const ltBg = backgroundFor(s, 'rgba(10, 15, 30, 0.85)');
  ltLayer.style.setProperty('--lt-bg', ltBg.css);
  ltLayer.classList.toggle('lt-glass', ltBg.glass);
  ltLayer.style.fontFamily = s.fontFamily || 'Montserrat, sans-serif';
  liftLowerThird();
}

// Lugar livre (arrastado na prévia): lado preso + x/y em % da tela
function setLtPlace(p) {
  const anchor = ['left', 'center', 'right'].includes(p.posAnchor) ? p.posAnchor : 'left';
  ltLayer.classList.remove('anchor-left', 'anchor-center', 'anchor-right');
  ltLayer.classList.add(`anchor-${anchor}`);
  ltLayer.style.setProperty('--lt-x', `${Number(p.posX ?? 6)}%`);
  ltLayer.style.setProperty('--lt-y', `${Number(p.posY ?? 80)}%`);
}

// Se a caixa da Mensagem ou uma faixa de hino/Bíblia estiver no rodapé, o nome sobe para não cobrir
function liftLowerThird() {
  let lift = 0;
  const boxes = [];
  // Usa o estado (e não a animação): durante a troca de parágrafo a caixa fica escondida por um instante
  if (!isCleared && !overlayContainer.classList.contains('telao-mode')) boxes.push(overlayBox);
  document.querySelectorAll('.screen-layer.layout-lower:not(.hidden) .screen-box').forEach(b => boxes.push(b));
  boxes.forEach(b => { lift = Math.max(lift, b.offsetHeight + 24); });
  const activeStyles = ltKind === 'special' ? specialStyles : ltStyles;
  ltLayer.style.setProperty('--lt-lift', String(activeStyles.position || 'bottom-left').startsWith('bottom') ? `${lift}px` : '0px');
  // O anúncio da leitura fica sempre embaixo
  readingLayer.style.setProperty('--rd-lift', `${lift}px`);
}

let ltPreviewing = false;
let ltPreviewTimer = null;

// Só nas prévias do painel: mostra o nome com o efeito escolhido e esconde, sem ir para o OBS
// Troca o visual da faixa (pregador ou louvor especial) quando muda quem vai aparecer
function useLtKind(kind) {
  const next = kind === 'special' ? 'special' : 'preacher';
  if (next === ltKind) return;
  ltKind = next;
  applyLowerThirdStyles();
}

function previewLowerThird(name, subtitle, kind) {
  if (ltState && ltState.visible) {
    // Na prévia "Como vai ficar" o nome já aparece: tira e põe de novo para ver o efeito
    if (NEXT && (ltState.kind || 'preacher') === kind) {
      clearTimeout(ltPreviewTimer);
      ltLayer.classList.add('hidden');
      ltPreviewTimer = setTimeout(() => ltLayer.classList.remove('hidden'), 1300);
    }
    return; // no OBS agora: já está no ar
  }
  useLtKind(kind);
  ltPreviewing = true;
  clearTimeout(ltPreviewTimer);
  ltName.textContent = name || 'Nome do pregador';
  ltSubtitle.textContent = subtitle || '';
  ltSubtitle.style.display = subtitle ? '' : 'none';
  ltLayer.classList.add('hidden');
  void ltLayer.offsetWidth;
  ltLayer.classList.remove('hidden');
  ltPreviewTimer = setTimeout(() => {
    ltLayer.classList.add('hidden');
    ltPreviewTimer = setTimeout(() => {
      ltPreviewing = false;
      updateLowerThird(ltState);
    }, 1500);
  }, 2600);
}

function updateLowerThird(lt) {
  ltState = lt || null;
  if (ltPreviewing && ltState && ltState.visible) {
    ltPreviewing = false;
    clearTimeout(ltPreviewTimer);
  }
  if (ltPreviewing) return;
  if (ltState && ltState.visible) useLtKind(ltState.kind);
  if (!ltState || !ltState.visible) {
    ltLayer.classList.add('hidden');
    return;
  }
  ltName.textContent = ltState.name;
  ltSubtitle.textContent = ltState.subtitle || '';
  ltSubtitle.style.display = ltState.subtitle ? '' : 'none';
  liftLowerThird();
  ltLayer.classList.remove('hidden');
}

// ================= Anúncio da leitura bíblica =================
// Bíblia aberta em 3D (desenho em overlay.html) com a faixa da passagem saindo da capa direita.

const readingLayer = document.getElementById('reading-layer');
const readingText = document.getElementById('reading-text');
const readingRef = document.getElementById('reading-ref');
const readingLabel = document.getElementById('reading-label');
let readingStyles = {};
let readingToken = null;
let readingHideTimer = null;

// Linhas do texto impresso nas páginas: seguem a curva da folha (mesmas curvas do desenho)
(function drawBibleLines() {
  const ns = 'http://www.w3.org/2000/svg';
  const group = document.getElementById('rd-lines');
  const top = [[14, 12], [64, 2], [120, 18]];
  const bottom = [[14, 128], [66, 114], [120, 126]];
  const q = (a, c, b, t) => (1 - t) * (1 - t) * a + 2 * t * (1 - t) * c + t * t * b;
  const yAt = (curve, x) => {
    let best = 0, dist = Infinity;
    for (let i = 0; i <= 100; i++) {
      const t = i / 100;
      const d = Math.abs(q(curve[0][0], curve[1][0], curve[2][0], t) - x);
      if (d < dist) { dist = d; best = t; }
    }
    return q(curve[0][1], curve[1][1], curve[2][1], best);
  };
  let seed = 7;
  const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  const line = (x1, x2, f, color, width) => {
    const pts = [];
    for (let i = 0; i <= 4; i++) {
      const x = x1 + (x2 - x1) * i / 4;
      const yt = yAt(top, x), yb = yAt(bottom, x);
      pts.push(`${x.toFixed(1)},${(yt + (yb - yt) * f).toFixed(1)}`);
    }
    const p = document.createElementNS(ns, 'polyline');
    p.setAttribute('points', pts.join(' '));
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', color);
    p.setAttribute('stroke-width', width);
    p.setAttribute('stroke-linecap', 'round');
    group.appendChild(p);
  };
  line(52, 82, 0.055, '#9b2a22', 1.3); // título do livro
  [[22, 62], [69, 110]].forEach(([a, b]) => {
    for (let f = 0.11; f < 0.95; f += 0.031) {
      const end = rnd() < 0.13 ? a + (b - a) * (0.3 + rnd() * 0.5) : b; // fim de parágrafo
      line(a, end, f, '#6f6656', 0.75);
      if (rnd() < 0.16) line(a, a + 1.6, f, '#c0392b', 1); // número do versículo
    }
  });
})();

// Passagem comprida: a letra diminui para caber na faixa
// Diminui a letra de `el` até ela caber em `available` pixels de largura
function shrinkToWidth(el, available) {
  el.style.fontSize = '';
  if (!el.offsetParent || available <= 0) return;
  const width = el.scrollWidth;
  if (width <= available) return;
  const size = parseFloat(getComputedStyle(el).fontSize);
  el.style.fontSize = `${Math.max(10, size * (available / width) * 0.98)}px`;
}

// Passagem comprida ("2 Tessalonicenses 2:1") ou tamanho grande: a letra diminui para caber,
// em qualquer estilo (nunca sai da tela)
function fitReadingText() {
  const look = readingStyles.look || 'photo';
  if (look === 'bible3d') {
    readingText.style.fontSize = '';
    const band = readingText.parentElement;
    let size = 4.2;
    for (let i = 0; i < 20 && band.scrollWidth > band.clientWidth + 1; i++) {
      size *= 0.93;
      readingText.style.fontSize = `${size}em`;
    }
  } else if (look === 'photo') {
    const ref = document.querySelector('.rd-photo-ref');
    shrinkToWidth(ref, ref.parentElement.clientWidth * 0.94);
  } else if (look === 'full') {
    const ref = document.querySelector('.rd-full-ref');
    shrinkToWidth(ref, ref.parentElement.clientWidth * 0.96);
  } else if (look.startsWith('custom:')) {
    const ref = document.querySelector('.rd-custom-ref');
    shrinkToWidth(ref, document.querySelector('.rd-custom-text').clientWidth * 0.98);
  } else {
    // Cartão, faixa clara e só linha: a caixa inteira cabe em 92% da tela
    const flat = document.querySelector('.rd-flat');
    readingRef.style.fontSize = '';
    if (!flat.offsetParent) return;
    const others = flat.scrollWidth - readingRef.scrollWidth;
    shrinkToWidth(readingRef, window.innerWidth * 0.92 - others);
  }
}

function setReadingText(text) {
  readingText.textContent = text;
  readingRef.textContent = text;
  document.querySelectorAll('.rd-ref-any').forEach(el => { el.textContent = text; });
  fitReadingText();
}

function applyReadingStyles() {
  const s = readingStyles;
  const font = s.fontFamily || "'Crimson Pro', serif";
  readingLayer.style.setProperty('--rd-scale', s.scale || 1);
  readingLayer.style.setProperty('--rd-text', s.textColor || '#ffffff');
  readingLayer.style.setProperty('--rd-band', s.bandColor || '#11151c');
  readingLayer.style.setProperty('--rd-border', s.borderColor || '#c99a2e');
  readingText.style.fontFamily = font;
  readingRef.style.fontFamily = font;
  document.querySelectorAll('.rd-ref-any').forEach(el => { el.style.fontFamily = font; });
  const label = s.label ?? 'LEITURA BÍBLICA';
  readingLabel.textContent = label;
  document.querySelectorAll('.rd-label-any').forEach(el => { el.textContent = label; });
  readingLayer.className = readingLayer.className.split(' ').filter(c => !c.startsWith('look-')).join(' ');
  const custom = String(s.look || '').startsWith('custom:');
  readingLayer.classList.add(custom ? 'look-custom' : `look-${s.look || 'photo'}`);
  applyCustomLook();
  readingLayer.classList.toggle('no-anim', s.animation === 'none');
  // Tela cheia com imagem própria (enviada no painel); sem ela, a imagem da Bíblia que vem com o app
  const fullBg = document.querySelector('.rd-full-bg');
  if (fullBg) fullBg.style.backgroundImage = s.fullImage ? `url("${s.fullImage}")` : '';
  fitReadingText();
}

// Estilo criado pelo operador (state.readingLooks): imagem, formato e onde vai a passagem
let readingLooks = [];
let customLookKey = '';
function applyCustomLook() {
  const look = String(readingStyles.look || '');
  const l = look.startsWith('custom:') ? readingLooks.find(x => `custom:${x.id}` === look) : null;
  const key = JSON.stringify(l);
  if (key === customLookKey) return;
  customLookKey = key;
  if (!l) return;
  const box = document.querySelector('.rd-custom');
  const img = box.querySelector('.rd-custom-img');
  box.classList.toggle('fmt-full', l.format === 'full');
  box.classList.toggle('fmt-band', l.format !== 'full');
  box.classList.toggle('no-img', !l.image);
  img.onload = fitReadingText;
  if (l.image) {
    if (img.getAttribute('src') !== l.image) img.src = l.image;
  } else img.removeAttribute('src');
  box.dataset.align = l.align;
  setCustomTextPlace(l);
  box.style.setProperty('--ch', `${l.bandHeight || 30}vh`);
  fitReadingText();
}

// Centro da área do texto: o arrastado na prévia (textX) ou o lado escolhido
function setCustomTextPlace(l) {
  const box = document.querySelector('.rd-custom');
  const w = Number(l.textWidth) || 80;
  const x = l.textX != null ? Number(l.textX) : l.align === 'left' ? 4 + w / 2 : l.align === 'right' ? 96 - w / 2 : 50;
  box.style.setProperty('--cx', `${x}%`);
  box.style.setProperty('--cy', `${l.textY}%`);
  box.style.setProperty('--cw', `${w}%`);
}

let readingLast = null;        // último estado do servidor (para voltar depois de uma prévia)
let readingPreviewing = false; // tocando a animação só na prévia do painel
let readingPreviewTimer = null;

function playReadingIn() {
  clearTimeout(readingHideTimer);
  fitReadingText();
  readingLayer.classList.remove('hidden', 'leaving', 'show');
  void readingLayer.offsetWidth;
  readingLayer.classList.add('show');
}

function playReadingOut(after) {
  readingLayer.classList.remove('show');
  readingLayer.classList.add('leaving');
  clearTimeout(readingHideTimer);
  // Sem animação: some na hora
  const wait = readingStyles.animation === 'none' ? 0 : 1850;
  readingHideTimer = setTimeout(() => {
    readingLayer.classList.remove('leaving');
    readingLayer.classList.add('hidden');
    if (after) after();
  }, wait);
}

function updateReading(state) {
  readingLast = state;
  if (Array.isArray(state.readingLooks)) {
    readingLooks = state.readingLooks;
    applyCustomLook();
  }
  const announce = state.readingAnnounce || {};
  const text = state.serviceReading || '';
  if (announce.visible && text) {
    // Entrou no ar de verdade: a prévia para
    if (readingPreviewing) {
      readingPreviewing = false;
      clearTimeout(readingPreviewTimer);
      readingToken = null;
    }
    if (readingText.textContent !== text) setReadingText(text);
    // Cada "Exibir" toca a entrada de novo
    if (announce.token !== readingToken || !readingLayer.classList.contains('show')) {
      readingToken = announce.token;
      playReadingIn();
    }
    return;
  }
  if (readingPreviewing) return;
  if (readingLayer.classList.contains('show')) playReadingOut();
}

// Só nas prévias do painel: mostra a entrada e a saída sem mandar nada para o OBS
function previewReading(text) {
  const live = readingLast && readingLast.readingAnnounce && readingLast.readingAnnounce.visible;
  if (live) {
    // Já está no ar: só repete a entrada aqui na prévia
    playReadingIn();
    return;
  }
  readingPreviewing = true;
  clearTimeout(readingPreviewTimer);
  setReadingText(text || 'Efésios 4:11');
  playReadingIn();
  readingPreviewTimer = setTimeout(() => playReadingOut(() => {
    readingPreviewing = false;
    if (readingLast) setReadingText(readingLast.serviceReading || '');
  }), 4500);
}

window.addEventListener('resize', fitReadingText);
// A fonte escolhida pode terminar de carregar depois: mede de novo
if (document.fonts) document.fonts.ready.then(fitReadingText);

// ================= Pedidos de oração =================
// Tela cheia: título com enfeite e os nomes em colunas (1, 2 ou 3, conforme a quantidade).
// A letra diminui sozinha quando a lista é grande.

const prayerLayer = document.getElementById('prayer-layer');
const prayerTitle = document.getElementById('prayer-title');
const prayerNames = document.getElementById('prayer-names');
let prayerStyles = {};
let prayerState = null;
let prayerKey = '';

function fitPrayerNames() {
  const names = prayerState ? prayerState.names : [];
  const cols = names.length <= 5 ? 1 : names.length <= 12 ? 2 : 3;
  const rows = Math.ceil(names.length / cols);
  prayerNames.style.gridTemplateRows = `repeat(${rows}, auto)`;
  prayerNames.style.gridTemplateColumns = `repeat(${cols}, auto)`;
  const base = 4.2 * (Number(prayerStyles.scale) || 1) * (cols === 3 ? 0.8 : 1);
  let size = base;
  prayerNames.style.fontSize = `${size}rem`;
  for (let i = 0; i < 20 && (prayerNames.scrollHeight > prayerNames.clientHeight + 1 || prayerNames.scrollWidth > prayerNames.clientWidth + 1); i++) {
    size *= 0.93;
    prayerNames.style.fontSize = `${size}rem`;
  }
}

function renderPrayer() {
  prayerTitle.textContent = prayerState.title || '';
  prayerNames.innerHTML = '';
  prayerState.names.forEach(name => {
    const div = document.createElement('div');
    div.className = 'prayer-name';
    div.textContent = name;
    prayerNames.appendChild(div);
  });
  fitPrayerNames();
}

function updatePrayer(p) {
  prayerState = p || null;
  if (!prayerState || !prayerState.visible || prayerState.names.length === 0) {
    prayerLayer.classList.add('hidden');
    prayerKey = '';
    return;
  }
  const key = `${prayerState.title}|${prayerState.names.join('|')}`;
  if (key !== prayerKey) {
    prayerKey = key;
    renderPrayer();
  }
  prayerLayer.classList.remove('hidden');
}

// A tela mudou de tamanho (OBS, prévia do painel): recalcula o tamanho da letra
window.addEventListener('resize', () => {
  if (prayerState && prayerState.names.length) fitPrayerNames();
});

function applyPrayerStyles() {
  const s = prayerStyles;
  prayerLayer.style.setProperty('--pr-accent', s.accentColor || '#f2b632');
  prayerLayer.style.setProperty('--pr-title', s.titleColor || '#f2b632');
  prayerLayer.style.setProperty('--pr-name', s.nameColor || '#ffffff');
  prayerLayer.style.fontFamily = s.fontFamily || 'Montserrat, sans-serif';
  prayerLayer.style.background = s.bgImage
    ? `linear-gradient(rgba(0,0,0,0.35), rgba(0,0,0,0.35)), url("${s.bgImage}") center / cover no-repeat, ${s.bgColor || '#333333'}`
    : (s.bgColor || '#333333');
  prayerLayer.classList.toggle('no-decor', s.decor === false);
  prayerLayer.classList.toggle('no-anim', s.noAnim === true);
  if (prayerState && prayerState.names.length) fitPrayerNames();
}

// ================= Conexão =================

// Hino/Bíblia: a tela no ar fica guardada em `air` (independe do que o operador abriu depois)
function onAir(content) {
  if (!content || content.isCleared || !content.air || !content.air.slide) return { ...(content || {}), slides: [], slideIndex: -1, isCleared: true };
  return { ...content, ...content.air, slides: [content.air.slide], slideIndex: 0, isCleared: false };
}

// Segunda prévia do painel ("Como vai ficar", ?preview=1&next=...): mostra só o próximo item
// da aba (que o painel manda por postMessage), com o estilo de agora. Nada disso vai para o OBS.
const NEXT = PREVIEW ? new URLSearchParams(window.location.search).get('next') : null;
let nextItem = null;
let nextLastState = null;

function nextView(state) {
  const view = {
    ...state,
    isCleared: true,
    messageAir: null,
    soundNow: null,
    hymn: { ...state.hymn, isCleared: true, air: null },
    bible: { ...state.bible, isCleared: true, air: null },
    media: { ...state.media, isCleared: true },
    prayer: { ...state.prayer, visible: false },
    lowerThird: { ...(state.lowerThird || {}), visible: false },
    readingAnnounce: { ...(state.readingAnnounce || {}), visible: false }
  };
  const it = nextItem;
  if (!it) return view;
  if (NEXT === 'message') return { ...view, isCleared: false, messageAir: it };
  if (NEXT === 'hymn') return { ...view, hymn: { ...state.hymn, isCleared: false, air: it } };
  if (NEXT === 'bible' && it.part === 'reading') {
    return { ...view, serviceReading: it.text, readingAnnounce: { visible: true, token: 'next' } };
  }
  if (NEXT === 'bible') return { ...view, bible: { ...state.bible, isCleared: false, air: it } };
  if (NEXT === 'culto' && it.part === 'prayer') {
    return { ...view, prayer: { visible: it.names.length > 0, title: it.title, names: it.names } };
  }
  if (NEXT === 'culto' && it.name) {
    return { ...view, lowerThird: { visible: true, name: it.name, subtitle: it.subtitle || '', kind: it.part === 'sp' ? 'special' : 'preacher', token: 0 } };
  }
  return view;
}

function applyState(state, useTransition) {
  if (NEXT) {
    nextLastState = state;
    state = nextView(state);
  }
  updateSchedule(state, !useTransition);
  // Mostra só o que foi para o ar (o operador pode estar navegando por outra mensagem/hino/capítulo)
  const air = state.messageAir;
  activeSermonTitle = air ? air.title : state.activeSermonTitle;
  currentParagraphNumber = air ? air.number : state.currentParagraphNumber;
  currentParagraphText = air ? air.text : state.currentParagraphText;
  isCleared = state.isCleared || !air;
  updateContent(useTransition);

  hymnLayer.setState(onAir(state.hymn), useTransition);
  bibleLayer.setState(onAir(state.bible), useTransition);
  updateMedia(state.media);
  updatePrayer(state.prayer);
  updateLowerThird(state.lowerThird);
  updateReading(state);
  // As caixas mudam de altura com a animação: confere de novo depois que assentam
  setTimeout(liftLowerThird, 450);
}

function connect() {
  const ws = new WebSocket(wsUrl);
  socket = ws;

  ws.onclose = () => {
    setTimeout(connect, reconnectInterval);
  };
  // O overlay do OBS (não as prévias do painel) avisa que está aberto: o painel mostra "OBS conectado"
  ws.onopen = () => {
    if (!PREVIEW) ws.send(JSON.stringify({ type: 'obs-hello' }));
  };

  ws.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);

      switch (data.type) {
        case 'init':
          styleConfig = data.payload.styles;
          // Ao conectar a caixa entra direto: a página pode ter recarregado com a mensagem no ar, e o texto não pode piscar
          overlayBox.style.transition = 'none';
          applyStyles();
          hymnLayer.setStyles(data.payload.hymnStyles || {});
          bibleLayer.setStyles(data.payload.bibleStyles || {});
          mediaStyles = data.payload.mediaStyles || {};
          applyMediaStyles();
          ltStyles = data.payload.lowerThirdStyles || {};
          specialStyles = data.payload.specialStyles || {};
          applyLowerThirdStyles();
          prayerStyles = data.payload.prayerStyles || {};
          applyPrayerStyles();
          readingStyles = data.payload.readingStyles || {};
          applyReadingStyles();
          applyState(data.payload, false); // sem transição ao conectar
          void overlayBox.offsetWidth;
          overlayBox.style.transition = '';
          break;

        case 'update-content':
          applyState(data.payload, true);
          break;

        case 'update-style':
          styleConfig = { ...styleConfig, ...data.payload };
          applyStyles();
          break;

        case 'update-hymn-style':
          hymnLayer.setStyles(data.payload);
          break;

        case 'update-bible-style':
          bibleLayer.setStyles(data.payload);
          break;

        case 'update-media-style':
          mediaStyles = { ...mediaStyles, ...data.payload };
          applyMediaStyles();
          break;

        case 'media-progress':
          if (PREVIEW) lastProgress = { ...data.payload, at: Date.now() };
          break;

        case 'update-prayer-style':
          prayerStyles = { ...prayerStyles, ...data.payload };
          applyPrayerStyles();
          break;

        case 'update-reading-style':
          readingStyles = { ...readingStyles, ...data.payload };
          applyReadingStyles();
          break;

        case 'update-lt-style':
          ltStyles = { ...ltStyles, ...data.payload };
          if (ltKind !== 'preacher') break;
          applyLowerThirdStyles();
          break;

        case 'update-special-style':
          specialStyles = { ...specialStyles, ...data.payload };
          if (ltKind === 'special') applyLowerThirdStyles();
          break;

      }
    } catch (err) {
      console.error('Erro ao processar mensagem do WebSocket:', err);
    }
  };
}

// ================= Ajustar arrastando (só na prévia "Como vai ficar" do Culto e da Bíblia) =================
// Arrasta o nome do pregador/louvor e a passagem dos estilos criados, puxa o canto para o tamanho
// e a borda de cima da faixa para a altura. Só manda para o painel quando solta (o painel manda
// para o servidor, e aí vale também no OBS).
const clampNum = (v, min, max) => Math.min(max, Math.max(min, v));
const round1 = (v) => Math.round(v * 10) / 10;

function postEdit(target, changes) {
  window.parent.postMessage({ type: 'preview-edit', target, changes }, window.location.origin);
}

function addHandle(el, name) {
  const handle = document.createElement('div');
  handle.className = `edit-handle edit-${name}`;
  handle.dataset.handle = name;
  el.appendChild(handle);
}

// start(evento, alça) devolve { move(ev), end() } ou null (não é com ele)
function dragOn(el, start) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const handle = e.target.closest('.edit-handle');
    const drag = start(e, handle ? handle.dataset.handle : 'move');
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    document.documentElement.classList.add('editing');
    let moved = false;
    const onMove = (ev) => {
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return;
      moved = true;
      drag.move(ev);
    };
    const onUp = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      document.documentElement.classList.remove('editing');
      if (moved) drag.end();
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  });
}

function setupLtEditing() {
  const box = ltLayer.querySelector('.lt-box');
  addHandle(box, 'size');
  dragOn(box, (e, handle) => {
    const special = ltKind === 'special';
    const s = special ? specialStyles : ltStyles;
    const target = special ? 'sp' : 'lt';
    const r = box.getBoundingClientRect();
    const W = window.innerWidth;
    const H = window.innerHeight;
    if (handle === 'size') {
      // Tamanho pela distância do canto de cima do nome até o mouse
      const startScale = Number(s.scale) || 1;
      const startDist = Math.max(30, Math.hypot(e.clientX - r.left, e.clientY - r.top));
      let scale = startScale;
      return {
        move: (ev) => {
          scale = clampNum(startScale * Math.hypot(ev.clientX - r.left, ev.clientY - r.top) / startDist, 0.6, 1.8);
          ltLayer.style.setProperty('--lt-scale', scale);
        },
        end: () => {
          s.scale = Math.round(scale * 100) / 100;
          postEdit(target, { scale: s.scale });
        }
      };
    }
    let place = null;
    return {
      move: (ev) => {
        const left = clampNum(r.left + ev.clientX - e.clientX, 0, W - r.width);
        const top = clampNum(r.top + ev.clientY - e.clientY, 0, H - r.height);
        const center = left + r.width / 2;
        // Perto da esquerda fica preso pela esquerda, perto da direita pela direita, no meio pelo centro
        const anchor = center < W * 0.38 ? 'left' : center > W * 0.62 ? 'right' : 'center';
        const x = anchor === 'left' ? left : anchor === 'right' ? W - left - r.width : center;
        place = { position: 'custom', posAnchor: anchor, posX: round1(x / W * 100), posY: round1((top + r.height / 2) / H * 100) };
        ltLayer.classList.remove(...[...ltLayer.classList].filter(c => c.startsWith('pos-')));
        ltLayer.classList.add('pos-custom');
        setLtPlace(place);
        ltLayer.style.setProperty('--lt-lift', '0px');
      },
      end: () => {
        if (!place) return;
        Object.assign(s, place);
        postEdit(target, place);
      }
    };
  });
}

function currentCustomLook() {
  const look = String(readingStyles.look || '');
  return look.startsWith('custom:') ? readingLooks.find(x => `custom:${x.id}` === look) : null;
}

function setupReadingEditing() {
  const box = document.querySelector('.rd-custom');
  const text = box.querySelector('.rd-custom-text');
  addHandle(text, 'size');
  addHandle(box, 'band');
  dragOn(text, (e, handle) => {
    const l = currentCustomLook();
    if (!l) return null;
    const b = box.getBoundingClientRect();
    const r = text.getBoundingClientRect();
    if (handle === 'size') {
      // Tamanho da letra (o mesmo "Tamanho" do anúncio) pela distância do centro da passagem
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const startScale = Number(readingStyles.scale) || 1;
      const startDist = Math.max(30, Math.hypot(e.clientX - cx, e.clientY - cy));
      let scale = startScale;
      return {
        move: (ev) => {
          scale = clampNum(startScale * Math.hypot(ev.clientX - cx, ev.clientY - cy) / startDist, 0.5, 2);
          readingLayer.style.setProperty('--rd-scale', scale);
          fitReadingText();
        },
        end: () => {
          readingStyles.scale = Math.round(scale * 100) / 100;
          postEdit('reading', { scale: readingStyles.scale });
        }
      };
    }
    let place = null;
    return {
      move: (ev) => {
        const x = (r.left + r.width / 2 + ev.clientX - e.clientX - b.left) / b.width * 100;
        const y = (r.top + r.height / 2 + ev.clientY - e.clientY - b.top) / b.height * 100;
        place = { textX: round1(clampNum(x, 0, 100)), textY: round1(clampNum(y, 5, 95)) };
        setCustomTextPlace({ ...l, ...place });
      },
      end: () => {
        if (!place) return;
        Object.assign(l, place);
        customLookKey = JSON.stringify(l);
        postEdit('reading-look', place);
      }
    };
  });
  dragOn(box, (e, handle) => {
    const l = currentCustomLook();
    if (handle !== 'band' || !l || l.format === 'full') return null;
    let height = null;
    return {
      move: (ev) => {
        height = Math.round(clampNum((window.innerHeight - ev.clientY) / window.innerHeight * 100, 8, 100));
        box.style.setProperty('--ch', `${height}vh`);
        fitReadingText();
      },
      end: () => {
        if (height == null) return;
        l.bandHeight = height;
        customLookKey = JSON.stringify(l);
        postEdit('reading-look', { bandHeight: height });
      }
    };
  });
}

if (NEXT === 'culto' || NEXT === 'bible') {
  document.documentElement.classList.add('edit-on');
  if (NEXT === 'culto') setupLtEditing();
  else setupReadingEditing();
}

// O painel pede para ver uma animação só na prévia dele (nunca chega no OBS)
if (PREVIEW) {
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin || !event.data) return;
    if (event.data.type === 'preview-reading') previewReading(event.data.text);
    if (event.data.type === 'preview-lt') previewLowerThird(event.data.name, event.data.subtitle, event.data.kind);
    if (event.data.type === 'preview-next' && NEXT) {
      nextItem = event.data.item || null;
      if (nextLastState) applyState(nextLastState, true);
    }
  });
}

connect();
