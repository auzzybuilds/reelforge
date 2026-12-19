(function () {
  'use strict';

  var jobs = new Map();
  var cards = new Map();
  var templates = [];
  var socket = null;
  var socketRetry = 0;
  var reconnectTimer = null;
  var pollTimer = null;
  var toastTimer = null;
  var bootRetry = 0;
  var bootTimer = null;

  function $(id) {
    return document.getElementById(id);
  }

  var els = {
    templates: $('templates'),
    jobs: $('jobs'),
    empty: $('empty'),
    stats: $('stats'),
    conn: $('conn'),
    connText: $('conn-text'),
    toast: $('toast'),
  };

  function api(path, options) {
    return fetch(path, options).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (body) {
          if (!res.ok) {
            var message = body && body.error && body.error.message ? body.error.message : 'Request failed (' + res.status + ')';
            var error = new Error(message);
            error.status = res.status;
            throw error;
          }
          return body;
        });
    });
  }

  function toast(message) {
    els.toast.textContent = message;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.hidden = true;
    }, 6000);
  }

  function fmtBytes(n) {
    if (n === null || n === undefined) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function fmtEta(seconds) {
    if (seconds === null || seconds === undefined) return '--';
    if (seconds < 1) return '<1s';
    if (seconds < 60) return Math.round(seconds) + 's';
    return Math.floor(seconds / 60) + 'm ' + Math.round(seconds % 60) + 's';
  }

  function fmtClock(ms) {
    var d = new Date(ms);
    function pad(v) {
      return v < 10 ? '0' + v : String(v);
    }
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  var STATUS_LABELS = {
    queued: 'Queued',
    running: 'Rendering',
    succeeded: 'Done',
    failed: 'Failed',
    canceled: 'Canceled',
  };

  // ---- templates ----

  function renderTemplates() {
    els.templates.textContent = '';
    if (templates.length === 0) {
      var none = document.createElement('p');
      none.className = 'job-meta';
      none.textContent = 'No templates are available on this server.';
      els.templates.appendChild(none);
      return;
    }
    templates.forEach(function (tpl) {
      var card = document.createElement('article');
      card.className = 'tpl';

      var frame = document.createElement('div');
      frame.className = 'tpl-frame ' + (tpl.width >= tpl.height ? 'wide' : 'tall');
      frame.textContent = tpl.width + '×' + tpl.height;
      frame.setAttribute('aria-hidden', 'true');

      var body = document.createElement('div');
      body.className = 'tpl-body';
      var title = document.createElement('h3');
      title.textContent = tpl.title;
      var desc = document.createElement('p');
      desc.textContent = tpl.description;
      var spec = document.createElement('div');
      spec.className = 'tpl-spec';
      spec.textContent = tpl.frames + ' frames · ' + tpl.durationSeconds + 's · ' + tpl.fps + ' fps · ' + tpl.scenes + ' scenes';
      body.appendChild(title);
      body.appendChild(desc);
      body.appendChild(spec);

      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn primary';
      button.textContent = 'Render';
      button.addEventListener('click', function () {
        button.disabled = true;
        button.textContent = 'Queuing…';
        api('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ template: tpl.name }),
        })
          .then(function (res) {
            if (res && res.job) upsertJob(res.job, true);
          })
          .catch(function (error) {
            toast(error.message);
          })
          .then(function () {
            button.disabled = false;
            button.textContent = 'Render';
          });
      });

      card.appendChild(frame);
      card.appendChild(body);
      card.appendChild(button);
      els.templates.appendChild(card);
    });
  }

  // ---- job cards ----

  function createCard() {
    var el = document.createElement('article');
    el.className = 'job';

    var head = document.createElement('div');
    head.className = 'job-head';
    var titleWrap = document.createElement('div');
    titleWrap.className = 'job-title';
    var name = document.createElement('h3');
    var sub = document.createElement('p');
    sub.className = 'job-sub';
    titleWrap.appendChild(name);
    titleWrap.appendChild(sub);
    var chip = document.createElement('span');
    chip.className = 'chip';
    head.appendChild(titleWrap);
    head.appendChild(chip);

    var bar = document.createElement('div');
    bar.className = 'bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    var fill = document.createElement('div');
    fill.className = 'bar-fill';
    bar.appendChild(fill);

    var meta = document.createElement('p');
    meta.className = 'job-meta';

    var errorBox = document.createElement('p');
    errorBox.className = 'job-error';
    errorBox.hidden = true;

    var actions = document.createElement('div');
    actions.className = 'job-actions';
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn ghost';
    cancel.textContent = 'Cancel';
    cancel.hidden = true;
    var download = document.createElement('a');
    download.className = 'btn ghost';
    download.textContent = 'Download MP4';
    download.hidden = true;
    actions.appendChild(cancel);
    actions.appendChild(download);

    var video = document.createElement('video');
    video.className = 'job-video';
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.hidden = true;

    el.appendChild(head);
    el.appendChild(bar);
    el.appendChild(meta);
    el.appendChild(errorBox);
    el.appendChild(actions);
    el.appendChild(video);

    var card = {
      el: el,
      name: name,
      sub: sub,
      chip: chip,
      bar: bar,
      fill: fill,
      meta: meta,
      errorBox: errorBox,
      cancel: cancel,
      download: download,
      video: video,
      videoUrl: null,
      job: null,
    };

    cancel.addEventListener('click', function () {
      if (!card.job) return;
      cancel.disabled = true;
      api('/api/jobs/' + encodeURIComponent(card.job.id), { method: 'DELETE' })
        .catch(function (error) {
          cancel.disabled = false;
          toast(error.message);
        });
    });

    return card;
  }

  function updateCard(card, job) {
    card.job = job;
    card.el.dataset.status = job.status;
    card.name.textContent = job.title;

    var source = job.template ? 'template:' + job.template : job.scenePath ? 'scene:' + job.scenePath : 'inline scene';
    card.sub.textContent = '#' + job.id.slice(0, 8) + ' · ' + source + ' · ' + fmtClock(job.createdAt);

    card.chip.textContent = STATUS_LABELS[job.status] || job.status;

    var p = job.progress || { renderedFrames: 0, totalFrames: 0, percent: 0, fps: 0, etaSeconds: null };
    var percent = job.status === 'succeeded' ? 100 : Math.max(0, Math.min(100, p.percent || 0));
    card.fill.style.width = percent.toFixed(1) + '%';
    card.bar.setAttribute('aria-valuenow', String(Math.round(percent)));

    var retryNote = job.attempts > 1 && (job.status === 'running' || job.status === 'queued') ? ' · attempt ' + job.attempts + ' of ' + job.maxAttempts : '';
    var text;
    if (job.status === 'queued') {
      text = 'Waiting for a worker' + retryNote;
    } else if (job.status === 'running') {
      text =
        (p.renderedFrames || 0) +
        ' / ' +
        (p.totalFrames || 0) +
        ' frames · ' +
        percent.toFixed(0) +
        '% · ' +
        (p.fps || 0).toFixed(1) +
        ' fps · ETA ' +
        fmtEta(p.etaSeconds) +
        retryNote;
    } else if (job.status === 'succeeded') {
      text = (p.totalFrames || p.renderedFrames || 0) + ' frames · ' + fmtBytes(job.outputBytes) + ' · finished ' + fmtClock(job.finishedAt || job.updatedAt);
    } else if (job.status === 'canceled') {
      text = 'Canceled ' + fmtClock(job.finishedAt || job.updatedAt);
    } else {
      text = 'Failed after ' + job.attempts + ' of ' + job.maxAttempts + ' attempts · ' + fmtClock(job.finishedAt || job.updatedAt);
    }
    card.meta.textContent = text;

    if (job.error && job.status !== 'succeeded' && job.status !== 'canceled') {
      card.errorBox.textContent = (job.status === 'queued' ? 'Last error: ' : '') + job.error;
      card.errorBox.hidden = false;
    } else {
      card.errorBox.hidden = true;
      card.errorBox.textContent = '';
    }

    var active = job.status === 'queued' || job.status === 'running';
    card.cancel.hidden = !active;
    card.cancel.disabled = !active;

    if (job.status === 'succeeded' && job.videoUrl) {
      if (card.videoUrl !== job.videoUrl) {
        card.videoUrl = job.videoUrl;
        card.video.src = job.videoUrl;
        card.video.hidden = false;
        card.download.href = job.videoUrl;
        card.download.setAttribute('download', job.id.slice(0, 8) + '.mp4');
      }
      card.download.hidden = false;
    } else {
      card.download.hidden = true;
      card.download.removeAttribute('href');
      if (card.videoUrl !== null) {
        card.videoUrl = null;
        card.video.removeAttribute('src');
        card.video.load();
        card.video.hidden = true;
      }
    }
  }

  function updateSummary() {
    var counts = { queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0 };
    jobs.forEach(function (job) {
      if (counts[job.status] !== undefined) counts[job.status] += 1;
    });
    var parts = [];
    if (counts.running) parts.push(counts.running + ' rendering');
    if (counts.queued) parts.push(counts.queued + ' queued');
    if (counts.succeeded) parts.push(counts.succeeded + ' done');
    if (counts.failed) parts.push(counts.failed + ' failed');
    if (counts.canceled) parts.push(counts.canceled + ' canceled');
    els.stats.textContent = parts.join(' · ');
    els.empty.hidden = jobs.size > 0;
  }

  function upsertJob(job, newest) {
    jobs.set(job.id, job);
    var card = cards.get(job.id);
    if (!card) {
      card = createCard();
      cards.set(job.id, card);
      if (newest) {
        els.jobs.prepend(card.el);
      } else {
        // Keep the list newest-first even when jobs arrive from a refresh or the polling fallback.
        var before = null;
        cards.forEach(function (other) {
          if (other === card || before !== null || !other.job) return;
          if ((other.job.createdAt || 0) < (job.createdAt || 0)) before = other;
        });
        if (before !== null) els.jobs.insertBefore(card.el, before.el);
        else els.jobs.appendChild(card.el);
      }
    }
    updateCard(card, job);
    updateSummary();
  }

  // ---- live updates ----

  function setConn(state, text) {
    els.conn.dataset.state = state;
    els.connText.textContent = text;
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function refreshJobs() {
    api('/api/jobs?limit=100')
      .then(function (res) {
        (res.jobs || []).forEach(function (job) {
          upsertJob(job, false);
        });
      })
      .catch(function () {
        // Keep the last known state; the next poll or socket event will update it.
      });
  }

  function startPolling() {
    if (pollTimer === null) pollTimer = setInterval(refreshJobs, 2000);
  }

  function scheduleReconnect() {
    if (reconnectTimer !== null) return;
    var delay = Math.min(8000, 500 * Math.pow(2, socketRetry));
    socketRetry = Math.min(socketRetry + 1, 6);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (socket) {
      try {
        socket.close();
      } catch {
        // Ignore: the old socket is being replaced.
      }
    }
    var scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var current = new WebSocket(scheme + '//' + location.host + '/ws');
    socket = current;

    current.onopen = function () {
      if (socket !== current) return;
      socketRetry = 0;
      setConn('live', 'Live');
      stopPolling();
      refreshJobs();
    };
    current.onmessage = function (event) {
      if (socket !== current) return;
      var message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'job' && message.job) upsertJob(message.job, true);
    };
    current.onclose = function () {
      if (socket !== current) return;
      setConn('polling', 'Polling');
      startPolling();
      scheduleReconnect();
    };
    current.onerror = function () {
      try {
        current.close();
      } catch {
        // The close handler schedules the reconnect.
      }
    };
  }

  // ---- boot ----

  function boot() {
    Promise.all([api('/api/templates'), api('/api/jobs?limit=100')])
      .then(function (results) {
        templates = results[0].templates || [];
        renderTemplates();
        (results[1].jobs || []).forEach(function (job) {
          upsertJob(job, false);
        });
        updateSummary();
        bootRetry = 0;
        connect();
      })
      .catch(function (error) {
        // The server may still be starting; keep trying with a growing delay instead of giving up.
        setConn('polling', 'Retrying');
        toast('Could not load the studio: ' + error.message + '. Retrying…');
        if (bootTimer === null) {
          var wait = Math.min(8000, 1000 * Math.pow(2, bootRetry));
          bootRetry = Math.min(bootRetry + 1, 3);
          bootTimer = setTimeout(function () {
            bootTimer = null;
            boot();
          }, wait);
        }
      });
  }

  boot();
})();
