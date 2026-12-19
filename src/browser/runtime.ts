/**
 * The in-browser runtime. `RUNTIME_SOURCE` is a classic script (no imports) that is injected
 * into every render page and into the preview page. It paints one frame at a time from a
 * CompiledVideo and never uses wall-clock time, CSS animations or transitions, so the same
 * frame index always produces the same pixels.
 *
 * Keep this file in sync with `timeline.ts`, `tracks.ts` and `easing.ts`; the tests compare
 * the runtime results with the TypeScript implementations.
 */

export const STAGE_CSS = [
  'html,body{margin:0;padding:0;background:#000;overflow:hidden;width:100%;height:100%}',
  '*{box-sizing:border-box}',
  '#rf-stage{position:absolute;left:0;top:0;overflow:hidden;isolation:isolate}',
  '.rf-scene{position:absolute;left:0;top:0;right:0;bottom:0;overflow:hidden}',
  '.rf-layer{position:absolute;transform-origin:center center;will-change:auto}',
  '.rf-wrap{overflow:hidden;display:block}',
  '.rf-img{display:block;width:100%;height:100%;user-select:none;-webkit-user-drag:none}',
].join('\n');

export const RUNTIME_SOURCE = String.raw`(function () {
  'use strict';
  if (window.__reelforge && window.__reelforge.version === 1) return;

  var EPS = 1e-9;

  // ---- easing (mirrors src/easing.ts) ----
  var c1 = 1.70158, c2 = c1 * 1.525, c3 = c1 + 1, c4 = (2 * Math.PI) / 3, c5 = (2 * Math.PI) / 4.5;
  function bounceOut(t) {
    var n1 = 7.5625, d1 = 2.75;
    if (t < 1 / d1) return n1 * t * t;
    if (t < 2 / d1) { var a = t - 1.5 / d1; return n1 * a * a + 0.75; }
    if (t < 2.5 / d1) { var b = t - 2.25 / d1; return n1 * b * b + 0.9375; }
    var c = t - 2.625 / d1; return n1 * c * c + 0.984375;
  }
  var EASINGS = {
    linear: function (t) { return t; },
    easeInQuad: function (t) { return t * t; },
    easeOutQuad: function (t) { return 1 - (1 - t) * (1 - t); },
    easeInOutQuad: function (t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; },
    easeInCubic: function (t) { return t * t * t; },
    easeOutCubic: function (t) { return 1 - Math.pow(1 - t, 3); },
    easeInOutCubic: function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; },
    easeInQuart: function (t) { return t * t * t * t; },
    easeOutQuart: function (t) { return 1 - Math.pow(1 - t, 4); },
    easeInOutQuart: function (t) { return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2; },
    easeInQuint: function (t) { return t * t * t * t * t; },
    easeOutQuint: function (t) { return 1 - Math.pow(1 - t, 5); },
    easeInOutQuint: function (t) { return t < 0.5 ? 16 * t * t * t * t * t : 1 - Math.pow(-2 * t + 2, 5) / 2; },
    easeInSine: function (t) { return 1 - Math.cos((t * Math.PI) / 2); },
    easeOutSine: function (t) { return Math.sin((t * Math.PI) / 2); },
    easeInOutSine: function (t) { return -(Math.cos(Math.PI * t) - 1) / 2; },
    easeInExpo: function (t) { return t === 0 ? 0 : Math.pow(2, 10 * t - 10); },
    easeOutExpo: function (t) { return t === 1 ? 1 : 1 - Math.pow(2, -10 * t); },
    easeInOutExpo: function (t) {
      if (t === 0) return 0;
      if (t === 1) return 1;
      return t < 0.5 ? Math.pow(2, 20 * t - 10) / 2 : (2 - Math.pow(2, -20 * t + 10)) / 2;
    },
    easeInCirc: function (t) { return 1 - Math.sqrt(1 - Math.pow(t, 2)); },
    easeOutCirc: function (t) { return Math.sqrt(1 - Math.pow(t - 1, 2)); },
    easeInOutCirc: function (t) {
      return t < 0.5 ? (1 - Math.sqrt(1 - Math.pow(2 * t, 2))) / 2 : (Math.sqrt(1 - Math.pow(-2 * t + 2, 2)) + 1) / 2;
    },
    easeInBack: function (t) { return c3 * t * t * t - c1 * t * t; },
    easeOutBack: function (t) { return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); },
    easeInOutBack: function (t) {
      return t < 0.5
        ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) / 2
        : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2;
    },
    easeInElastic: function (t) { return t === 0 ? 0 : t === 1 ? 1 : -Math.pow(2, 10 * t - 10) * Math.sin((t * 10 - 10.75) * c4); },
    easeOutElastic: function (t) { return t === 0 ? 0 : t === 1 ? 1 : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1; },
    easeInOutElastic: function (t) {
      if (t === 0) return 0;
      if (t === 1) return 1;
      return t < 0.5
        ? -(Math.pow(2, 20 * t - 10) * Math.sin((20 * t - 11.125) * c5)) / 2
        : (Math.pow(2, -20 * t + 10) * Math.sin((20 * t - 11.125) * c5)) / 2 + 1;
    },
    easeInBounce: function (t) { return 1 - bounceOut(1 - t); },
    easeOutBounce: bounceOut,
    easeInOutBounce: function (t) { return t < 0.5 ? (1 - bounceOut(1 - 2 * t)) / 2 : (1 + bounceOut(2 * t - 1)) / 2; }
  };
  var bezierCache = {};
  function cubicBezier(x1, y1, x2, y2) {
    var cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    var cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    function sx(t) { return ((ax * t + bx) * t + cx) * t; }
    function sy(t) { return ((ay * t + by) * t + cy) * t; }
    function dx(t) { return (3 * ax * t + 2 * bx) * t + cx; }
    function solve(x) {
      var t = x, i, err, d;
      for (i = 0; i < 8; i++) {
        err = sx(t) - x;
        if (Math.abs(err) < 1e-7) return t;
        d = dx(t);
        if (Math.abs(d) < 1e-6) break;
        t -= err / d;
      }
      var lo = 0, hi = 1;
      t = x;
      for (i = 0; i < 40; i++) {
        var cur = sx(t);
        if (Math.abs(cur - x) < 1e-7) return t;
        if (cur < x) lo = t; else hi = t;
        t = (lo + hi) / 2;
      }
      return t;
    }
    return function (input) {
      if (!isFinite(input)) return input > 0 ? 1 : 0;
      if (input <= 0) return 0;
      if (input >= 1) return 1;
      return sy(solve(input));
    };
  }
  function easingFn(ease) {
    if (ease === undefined || ease === null) return EASINGS.linear;
    if (typeof ease === 'string') return EASINGS[ease] || EASINGS.linear;
    var key = ease.join(',');
    if (!bezierCache[key]) bezierCache[key] = cubicBezier(ease[0], ease[1], ease[2], ease[3]);
    return bezierCache[key];
  }
  function applyEasing(ease, t) {
    if (!isFinite(t) || t <= 0) return 0;
    if (t >= 1) return 1;
    return easingFn(ease)(t);
  }
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

  // ---- tracks ----
  function evalTrack(value, time) {
    if (typeof value === 'number') return value;
    if (!value || value.length === 0) return 0;
    var first = value[0];
    if (time <= first.at) return first.value;
    var last = value[value.length - 1];
    if (time >= last.at) return last.value;
    var lo = 0, hi = value.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (value[mid].at <= time) lo = mid; else hi = mid;
    }
    var a = value[lo], b = value[hi];
    var span = b.at - a.at;
    var t = span <= 0 ? 1 : (time - a.at) / span;
    return a.value + (b.value - a.value) * applyEasing(a.ease, t);
  }

  // ---- paint helpers ----
  function paintCss(paint) {
    if (paint === null || paint === undefined) return null;
    if (typeof paint === 'string') return paint;
    var stops = paint.stops.map(function (s) { return s.color + ' ' + Math.round(clamp01(s.at) * 10000) / 100 + '%'; }).join(', ');
    if (paint.type === 'linear') return 'linear-gradient(' + (paint.angle === undefined ? 180 : paint.angle) + 'deg, ' + stops + ')';
    return 'radial-gradient(' + (paint.shape || 'circle') + ' ' + (paint.size || 'farthest-corner') + ' at ' + (paint.at || '50% 50%') + ', ' + stops + ')';
  }

  // ---- timeline (mirrors src/timeline.ts) ----
  function resolveFrame(frame) {
    var tl = compiled.timeline;
    var time = frame / tl.fps;
    var segs = tl.segments;
    var seg = segs[segs.length - 1];
    for (var i = segs.length - 1; i >= 0; i--) {
      if (time >= segs[i].start - EPS) { seg = segs[i]; break; }
    }
    var state = {
      frame: frame, time: time, sceneIndex: seg.index, localTime: time - seg.start,
      fromLocalTime: null, transition: null
    };
    var inc = seg.transitionIn;
    if (inc && seg.index > 0 && time < seg.transitionEnd - EPS) {
      var p = clamp01((time - seg.start) / inc.duration);
      state.transition = {
        fromIndex: seg.index - 1, toIndex: seg.index, progress: p,
        eased: applyEasing(inc.ease, p), type: inc.type, direction: inc.direction
      };
      state.fromLocalTime = time - segs[seg.index - 1].start;
    }
    return state;
  }

  // ---- DOM building ----
  var compiled = null;
  var stage = null;
  var images = {};

  function enterExit(type, e, distance) {
    // Returns the pose at eased progress e (0 = just starting to enter, 1 = at rest).
    var rem = 1 - e;
    var pose = { dx: 0, dy: 0, scale: 1, opacity: 1 };
    if (type === 'fade') pose.opacity = e;
    else if (type === 'slideUp') { pose.dy = distance * rem; pose.opacity = e; }
    else if (type === 'slideDown') { pose.dy = -distance * rem; pose.opacity = e; }
    else if (type === 'slideLeft') { pose.dx = distance * rem; pose.opacity = e; }
    else if (type === 'slideRight') { pose.dx = -distance * rem; pose.opacity = e; }
    else if (type === 'zoomIn') { pose.scale = 1 - 0.2 * rem; pose.opacity = e; }
    else if (type === 'zoomOut') { pose.scale = 1 + 0.2 * rem; pose.opacity = e; }
    return pose;
  }

  function applyPose(target, pose, sign) {
    if (sign > 0) {
      target.dx += pose.dx; target.dy += pose.dy; target.scale *= pose.scale; target.opacity *= pose.opacity;
    } else {
      // Exit animations move in the named direction: slideUp leaves upward, slideLeft leaves to the left.
      target.dx -= pose.dx; target.dy -= pose.dy; target.scale *= pose.scale; target.opacity *= pose.opacity;
    }
  }

  function buildLayer(layer, localTime, sceneDuration, index) {
    var from = layer.from === undefined ? 0 : layer.from;
    var to = layer.to === undefined ? sceneDuration : layer.to;
    if (localTime < from - EPS || localTime >= to - EPS) return null;

    var pose = {
      dx: 0, dy: 0, scale: 1,
      opacity: clamp01(evalTrack(layer.opacity === undefined ? 1 : layer.opacity, localTime))
    };
    if (layer.enter) {
      var en = layer.enter;
      var ep = clamp01((localTime - from - (en.delay || 0)) / en.duration);
      applyPose(pose, enterExit(en.type, applyEasing(en.ease, ep), en.distance === undefined ? 80 : en.distance), 1);
    }
    if (layer.exit) {
      var ex = layer.exit;
      var xp = clamp01((to - (ex.delay || 0) - localTime) / ex.duration);
      applyPose(pose, enterExit(ex.type, applyEasing(ex.ease, xp), ex.distance === undefined ? 80 : ex.distance), -1);
    }
    if (pose.opacity <= 0.0005) return null;
    if (pose.scale <= 0.0005) return null;

    var x = evalTrack(layer.x, localTime) + pose.dx;
    var y = evalTrack(layer.y, localTime) + pose.dy;
    var scale = evalTrack(layer.scale === undefined ? 1 : layer.scale, localTime) * pose.scale;
    var rotate = evalTrack(layer.rotate === undefined ? 0 : layer.rotate, localTime);

    var el = document.createElement('div');
    el.className = 'rf-layer';
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.style.opacity = String(Math.round(pose.opacity * 10000) / 10000);
    el.style.transform = 'translate(-50%, -50%) rotate(' + rotate + 'deg) scale(' + scale + ')';
    el.style.zIndex = String(Math.round((layer.z || 0) * 1000) + index + 1000000);
    if (layer.blend && layer.blend !== 'normal') el.style.mixBlendMode = layer.blend;
    if (layer.blur) el.style.filter = 'blur(' + layer.blur + 'px)';

    if (layer.type === 'text') buildText(el, layer);
    else if (layer.type === 'shape') buildShape(el, layer);
    else if (layer.type === 'image') buildImage(el, layer);
    else return null;
    return el;
  }

  function buildText(el, layer) {
    var fontSize = layer.fontSize === undefined ? 72 : layer.fontSize;
    var text = layer.text;
    if (layer.textTransform === 'uppercase') text = text.toUpperCase();
    else if (layer.textTransform === 'lowercase') text = text.toLowerCase();
    el.textContent = text;
    var s = el.style;
    s.fontSize = fontSize + 'px';
    s.fontWeight = String(layer.fontWeight === undefined ? 600 : layer.fontWeight);
    s.fontStyle = layer.fontStyle || 'normal';
    s.fontFamily = layer.fontFamily || '"Inter", "Liberation Sans", "Helvetica Neue", Arial, "DejaVu Sans", sans-serif';
    s.lineHeight = String(layer.lineHeight === undefined ? 1.15 : layer.lineHeight);
    s.letterSpacing = (layer.letterSpacing || 0) + 'px';
    s.textAlign = layer.align || 'center';
    s.whiteSpace = layer.width ? 'pre-wrap' : 'pre';
    s.overflowWrap = layer.width ? 'break-word' : 'normal';
    if (layer.width) s.width = layer.width + 'px';
    s.color = layer.color || '#ffffff';

    if (layer.paint) {
      s.backgroundImage = paintCss(layer.paint);
      s.webkitBackgroundClip = 'text';
      s.backgroundClip = 'text';
      s.color = 'transparent';
      s.webkitTextFillColor = 'transparent';
    }
    if (layer.stroke) s.webkitTextStroke = layer.stroke.width + 'px ' + layer.stroke.color;
    if (layer.shadow) {
      var sh = layer.shadow;
      s.textShadow = (sh.x || 0) + 'px ' + (sh.y || 0) + 'px ' + (sh.blur || 0) + 'px ' + (sh.color || 'rgba(0,0,0,0.5)');
    }
  }

  function buildShape(el, layer) {
    var s = el.style;
    var w = layer.width;
    var h = layer.height === undefined ? (layer.shape === 'circle' || layer.shape === 'ring' ? w : layer.shape === 'triangle' ? w / 2 : 4) : layer.height;
    var fill = paintCss(layer.fill === undefined ? '#ffffff' : layer.fill);
    var strokeW = layer.strokeWidth || 0;
    var strokeC = layer.stroke || null;

    if (layer.shape === 'rect') {
      s.width = w + 'px';
      s.height = h + 'px';
      if (fill) s.background = fill;
      if (layer.radius) s.borderRadius = layer.radius + 'px';
      if (strokeW > 0 && strokeC) s.border = strokeW + 'px solid ' + strokeC;
    } else if (layer.shape === 'circle') {
      s.width = w + 'px';
      s.height = h + 'px';
      s.borderRadius = '50%';
      if (fill) s.background = fill;
      if (strokeW > 0 && strokeC) s.border = strokeW + 'px solid ' + strokeC;
    } else if (layer.shape === 'ring') {
      var ringW = layer.ringWidth === undefined ? 8 : layer.ringWidth;
      var ringColor = strokeC || (typeof layer.fill === 'string' ? layer.fill : '#ffffff');
      s.width = w + 'px';
      s.height = h + 'px';
      s.borderRadius = '50%';
      s.border = ringW + 'px solid ' + ringColor;
    } else if (layer.shape === 'triangle') {
      s.width = w + 'px';
      s.height = h + 'px';
      if (fill) s.background = fill;
      s.clipPath = 'polygon(50% 0%, 100% 100%, 0% 100%)';
    } else if (layer.shape === 'line') {
      s.width = w + 'px';
      s.height = h + 'px';
      s.borderRadius = h / 2 + 'px';
      s.background = fill || strokeC || '#ffffff';
    }
  }

  function buildImage(el, layer) {
    var s = el.style;
    var wrap = document.createElement('div');
    wrap.className = 'rf-wrap';
    wrap.style.width = layer.width + 'px';
    wrap.style.height = layer.height + 'px';
    if (layer.radius) wrap.style.borderRadius = layer.radius + 'px';
    var img = document.createElement('img');
    img.className = 'rf-img';
    img.alt = '';
    img.draggable = false;
    img.decoding = 'sync';
    img.style.objectFit = layer.fit || 'cover';
    img.src = images[layer.src] ? images[layer.src].src : layer.src;
    wrap.appendChild(img);
    el.appendChild(wrap);
  }

  function buildScene(sceneIndex, localTime) {
    var scene = compiled.scenes[sceneIndex];
    var sceneEl = document.createElement('div');
    sceneEl.className = 'rf-scene';
    sceneEl.setAttribute('data-scene', String(sceneIndex));
    var bg = paintCss(scene.background);
    if (bg) sceneEl.style.background = bg;
    var layers = scene.layers;
    for (var i = 0; i < layers.length; i++) {
      var el = buildLayer(layers[i], localTime, scene.duration, i);
      if (el) sceneEl.appendChild(el);
    }
    return sceneEl;
  }

  function applyTransition(fromEl, toEl, tr) {
    var W = compiled.meta.width, H = compiled.meta.height;
    var e = tr.eased;
    var dir = tr.direction;
    if (tr.type === 'fade') {
      toEl.style.opacity = String(e);
    } else if (tr.type === 'slide') {
      var dx = 0, dy = 0;
      if (dir === 'left') dx = W; else if (dir === 'right') dx = -W; else if (dir === 'up') dy = H; else dy = -H;
      toEl.style.transform = 'translate(' + dx * (1 - e) + 'px, ' + dy * (1 - e) + 'px)';
      fromEl.style.transform = 'translate(' + -dx * e + 'px, ' + -dy * e + 'px)';
    } else if (tr.type === 'wipe') {
      var rw = (W * (1 - e)) + 'px', rh = (H * (1 - e)) + 'px';
      if (dir === 'left') toEl.style.clipPath = 'inset(0px 0px 0px ' + rw + ')';
      else if (dir === 'right') toEl.style.clipPath = 'inset(0px ' + rw + ' 0px 0px)';
      else if (dir === 'up') toEl.style.clipPath = 'inset(' + rh + ' 0px 0px 0px)';
      else toEl.style.clipPath = 'inset(0px 0px ' + rh + ' 0px)';
    } else if (tr.type === 'zoom') {
      toEl.style.opacity = String(e);
      toEl.style.transform = 'scale(' + (1.08 - 0.08 * e) + ')';
      fromEl.style.opacity = String(1 - e);
      fromEl.style.transform = 'scale(' + (1 + 0.05 * e) + ')';
    }
  }

  function loadImages(video) {
    var urls = {};
    video.scenes.forEach(function (scene) {
      scene.layers.forEach(function (layer) {
        if (layer.type === 'image' && !urls[layer.src]) urls[layer.src] = true;
      });
    });
    var list = Object.keys(urls);
    return Promise.all(list.map(function (url) {
      return new Promise(function (resolve, reject) {
        var img = new Image();
        img.onload = function () {
          var done = function () { images[url] = img; resolve(); };
          if (img.decode) img.decode().then(done, done); else done();
        };
        img.onerror = function () { reject(new Error('Failed to load image: ' + url.slice(0, 120))); };
        img.src = url;
      });
    }));
  }

  function makeStage(output) {
    var host = document.getElementById('rf-root') || document.body;
    var el = document.getElementById('rf-stage');
    if (!el) {
      el = document.createElement('div');
      el.id = 'rf-stage';
      host.appendChild(el);
    }
    el.style.width = compiled.meta.width + 'px';
    el.style.height = compiled.meta.height + 'px';
    el.style.background = paintCss(compiled.background) || '#000000';
    el.style.transformOrigin = '0 0';
    if (output && output.width && output.height && (output.width !== compiled.meta.width || output.height !== compiled.meta.height)) {
      el.style.transform = 'scale(' + (output.width / compiled.meta.width) + ', ' + (output.height / compiled.meta.height) + ')';
    } else {
      el.style.transform = 'none';
    }
    stage = el;
  }

  window.__reelforge = {
    version: 1,
    easingNames: Object.keys(EASINGS),
    evaluate: function (ease, t) { return applyEasing(ease, t); },
    init: function (video, output) {
      compiled = video;
      return loadImages(video).then(function () {
        return document.fonts && document.fonts.ready ? document.fonts.ready : null;
      }).then(function () {
        makeStage(output);
        return { totalFrames: compiled.timeline.totalFrames, fps: compiled.timeline.fps, width: compiled.meta.width, height: compiled.meta.height };
      });
    },
    plan: function (frame) { return resolveFrame(frame); },
    paint: function (frame) {
      if (!compiled || !stage) throw new Error('Reelforge runtime is not initialised');
      var state = resolveFrame(frame);
      while (stage.firstChild) stage.removeChild(stage.firstChild);
      var top = buildScene(state.sceneIndex, state.localTime);
      if (state.transition && state.fromLocalTime !== null) {
        var from = buildScene(state.transition.fromIndex, state.fromLocalTime);
        stage.appendChild(from);
        stage.appendChild(top);
        applyTransition(from, top, state.transition);
      } else {
        stage.appendChild(top);
      }
      // Force a style and layout flush so the next screenshot always sees this frame.
      void stage.offsetHeight;
      return {
        frame: frame,
        sceneIndex: state.sceneIndex,
        localTime: state.localTime,
        fromLocalTime: state.fromLocalTime,
        transition: state.transition,
        layers: top.children.length
      };
    }
  };
})();`;
