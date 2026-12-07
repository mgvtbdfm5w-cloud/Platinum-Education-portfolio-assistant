/*
 * Stand-in for Claude's artifact runtime, so the Portfolio Assistant page runs
 * on its own website. It provides the two capabilities the page uses:
 *   sample    -> asks Claude through this site's own server (/api/claude)
 *   downloads -> saves a file with a normal browser download
 * Every other capability resolves to null, which the page already handles.
 */
(function () {
  if (window.claude) return; // inside Claude: use the real runtime

  var MAX_IMAGES = 12;
  var MAX_SIDE = 1568;
  var TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

  function fail(code, message, text) {
    var e = { code: code, message: message || code };
    if (text) e.text = text;
    return e;
  }

  function toList(images) {
    if (!images) return [];
    if (images instanceof Blob) return [images];
    return Array.prototype.slice.call(images);
  }

  // Shrink each image to at most 1568px on its longest side and send it as JPEG.
  function encodeImage(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () {
        try {
          var k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
          var c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(img.naturalWidth * k));
          c.height = Math.max(1, Math.round(img.naturalHeight * k));
          var x = c.getContext("2d");
          x.fillStyle = "#FFFFFF";
          x.fillRect(0, 0, c.width, c.height);
          x.drawImage(img, 0, 0, c.width, c.height);
          var data = c.toDataURL("image/jpeg", 0.85);
          resolve({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: data.split(",")[1] } });
        } catch (err) {
          reject(fail("image_rejected", "Image could not be prepared"));
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(fail("image_rejected", "Image could not be read"));
      };
      img.src = url;
    });
  }

  function toMessages(input) {
    if (typeof input === "string") {
      if (!input.trim()) throw fail("invalid_request", "Empty prompt");
      return [{ role: "user", content: input }];
    }
    if (!Array.isArray(input) || !input.length) throw fail("invalid_request", "Input must be a string or a list of turns");
    var out = [];
    input.forEach(function (t) {
      if (!t || (t.role !== "user" && t.role !== "assistant") || typeof t.content !== "string" || !t.content.trim()) {
        throw fail("invalid_request", "Each turn needs a user or assistant role and text");
      }
      var last = out[out.length - 1];
      if (last && last.role === t.role) last.content += "\n\n" + t.content; // merge same-role turns
      else out.push({ role: t.role, content: t.content });
    });
    if (out[0].role !== "user" || out[out.length - 1].role !== "user") throw fail("invalid_request", "Turns must start and end with a user turn");
    return out;
  }

  async function sample(input, opts) {
    opts = opts || {};
    var messages = toMessages(input);
    var files = toList(opts.images);
    if (files.length > MAX_IMAGES) throw fail("image_rejected", "Too many images");
    for (var i = 0; i < files.length; i++) {
      if (TYPES.indexOf(files[i].type) < 0) throw fail("image_rejected", "Unsupported image type");
    }
    if (opts.signal && opts.signal.aborted) throw fail("cancelled");
    var blocks = await Promise.all(files.map(encodeImage));
    if (blocks.length) {
      var lastTurn = messages[messages.length - 1];
      lastTurn.content = blocks.concat([{ type: "text", text: lastTurn.content }]);
    }

    var res;
    try {
      res = await fetch("api/claude", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "portfolio-assistant" },
        body: JSON.stringify({ messages: messages, tier: opts.modelTier || "default" }),
        signal: opts.signal,
        credentials: "same-origin"
      });
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw fail("cancelled");
      throw fail("upstream_error", "Network error");
    }
    var body = null;
    try { body = await res.json(); } catch (err) { body = null; }
    if (!res.ok || !body || typeof body.text !== "string") {
      var code = (body && body.code) || (res.status === 429 ? "rate_limited" : res.status === 413 ? "prompt_too_large" : "upstream_error");
      throw fail(code, (body && body.message) || ("HTTP " + res.status));
    }
    if (!body.text.trim()) throw fail("empty_completion", "No text came back");
    if (typeof opts.onText === "function") {
      try { opts.onText({ text: body.text, delta: body.text }); } catch (err) { console.error(err); }
    }
    return { text: body.text, truncated: !!body.truncated, modelTierApplied: opts.modelTier || "default" };
  }

  sample.json = async function (input, opts) {
    var r = await sample(input, opts);
    if (r.truncated) throw fail("invalid_json", "The answer was cut short", r.text);
    var t = r.text.trim();
    var tries = [t];
    var fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) tries.push(fence[1]);
    var a = t.search(/[\[{]/), b = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
    if (a >= 0 && b > a) tries.push(t.slice(a, b + 1));
    for (var i = 0; i < tries.length; i++) {
      try { return JSON.parse(tries[i]); } catch (err) { /* try the next form */ }
    }
    throw fail("invalid_json", "No JSON value in the answer", r.text);
  };

  sample.limits = async function () {
    return { maxPromptBytes: 262144, images: { maxCount: MAX_IMAGES, maxInputBytes: 20 * 1024 * 1024, mediaTypes: TYPES.slice() } };
  };

  var downloads = {
    save: async function (req) {
      if (!req || typeof req.filename !== "string" || !req.filename) throw fail("bad_request", "A filename is needed");
      var blob = req.data instanceof Blob ? req.data : new Blob([req.data]);
      if (!blob.size) throw fail("bad_request", "The file is empty");
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = req.filename;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      return { status: "saved" };
    }
  };

  window.claude = Object.freeze({
    use: function (name) {
      if (name === "sample") return Promise.resolve(sample);
      if (name === "downloads") return Promise.resolve(downloads);
      return Promise.resolve(null);
    }
  });
})();
