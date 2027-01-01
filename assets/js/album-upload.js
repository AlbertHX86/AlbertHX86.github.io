/* Hidden uploader for the Album page: click the "Album" title, enter the password, add or delete photos.
 *
 * How it works (no server): the password decrypts a GitHub token that is stored, encrypted, in
 * _data/album_upload.json (see _tools/set_album_upload.py). The photo is resized and re-encoded in
 * the browser (which drops EXIF/GPS), then committed to the repo through the GitHub API; GitHub
 * Pages rebuilds the site about a minute later. Deleting commits the removal of both image files and
 * the album.yml entry; the photo stays in the repo's git history. The password and token live in
 * memory only.
 */
(function () {
  "use strict";
  var cfgEl = document.getElementById("album-upload-config");
  var title = document.querySelector(".page__title");
  if (!cfgEl || !title) return;
  var cfg;
  try { cfg = JSON.parse(cfgEl.textContent); } catch (e) { return; }
  if (!cfg || !cfg.ct || !window.crypto || !crypto.subtle) return;

  var FULL_EDGE = 2400, THUMB_EDGE = 1000, QUALITY = 0.86;
  var token = null; // set after a correct password; never stored anywhere

  function b64ToBytes(s) {
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function bytesToB64(bytes) {
    var s = "", chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(s);
  }

  // PBKDF2-SHA256 -> AES-256-GCM; ciphertext is "ct || tag", as produced by _tools/set_album_upload.py
  async function decryptToken(password) {
    var base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
    var key = await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: b64ToBytes(cfg.salt), iterations: cfg.iter },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
    var plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64ToBytes(cfg.iv) }, key, b64ToBytes(cfg.ct));
    return new TextDecoder().decode(plain);
  }

  function slugify(text) {
    return text.normalize("NFKD").replace(/[^\x00-\x7F]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "photo";
  }

  async function loadBitmap(file) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch (e) { /* fall through */ }
    }
    return await new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("这张图片浏览器打不开（HEIC 请先转成 JPG，或用 Safari）")); };
      img.src = url;
    });
  }

  // Re-encoding through a canvas writes a fresh JPEG with no EXIF/GPS.
  async function renderJpeg(bitmap, edge) {
    var w = bitmap.width, h = bitmap.height, k = Math.min(1, edge / Math.max(w, h));
    var cw = Math.round(w * k), ch = Math.round(h * k);
    var c = document.createElement("canvas");
    c.width = cw; c.height = ch;
    var ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, cw, ch);
    var blob = await new Promise(function (r) { c.toBlob(r, "image/jpeg", QUALITY); });
    if (!blob) throw new Error("图片处理失败");
    return { b64: bytesToB64(new Uint8Array(await blob.arrayBuffer())), w: cw, h: ch };
  }

  async function gh(path, opts) {
    opts = opts || {};
    var res = await fetch("https://api.github.com/repos/" + cfg.repo + path, {
      method: opts.method || "GET",
      cache: "no-store", // GitHub lets browsers cache GETs for 60 s, which would hide the previous commit
      headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    if (!res.ok) {
      var msg = "";
      try { msg = (await res.json()).message || ""; } catch (e) { /* ignore */ }
      throw new Error("GitHub " + res.status + (msg ? "：" + msg : ""));
    }
    return res.json();
  }

  function q(v) { return JSON.stringify(v); } // a JSON string is a valid double-quoted YAML scalar

  async function upload(f, setStatus) {
    setStatus("处理图片…");
    var bmp = await loadBitmap(f.file);
    var full = await renderJpeg(bmp, FULL_EDGE);
    var thumb = await renderJpeg(bmp, THUMB_EDGE);

    setStatus("读取相册数据…");
    var branch = cfg.branch || "master";
    var ref = await gh("/git/ref/heads/" + branch);
    var head = ref.object.sha;
    var commit = await gh("/git/commits/" + head);
    var file = await gh("/contents/_data/album.yml?ref=" + encodeURIComponent(branch));
    var old = new TextDecoder().decode(b64ToBytes(file.content.replace(/\s/g, "")));

    // The time suffix keeps a re-uploaded photo from reusing a deleted one's URL, which browsers may have cached.
    var base = (f.date ? f.date + "-" : "") + slugify(f.title) + "-" + Math.floor(Date.now() / 1000).toString(36), slug = base, n = 2;
    while (old.indexOf("src: " + q(slug)) !== -1) { slug = base + "-" + n; n++; }

    var lines = ["- src: " + q(slug), "  title: " + q(f.title)];
    if (f.place) lines.push("  place: " + q(f.place));
    if (f.date) lines.push("  date: " + q(f.date));
    if (f.note) lines.push("  note: " + q(f.note));
    lines.push("  alt: " + q(f.alt || f.title), "  width: " + full.w, "  height: " + full.h);
    var entry = lines.join("\n") + "\n";

    var parts = old.split("\n"), head1 = "";
    if (parts[0].charAt(0) === "#") head1 = parts.shift() + "\n";
    var body = parts.join("\n").replace(/^\n+/, "");
    if (/^\s*(\[\])?\s*$/.test(body)) body = "";
    var next = head1 + entry + (body ? "\n" + body : "");

    setStatus("上传到 GitHub…");
    var blobs = await Promise.all([
      gh("/git/blobs", { method: "POST", body: { content: full.b64, encoding: "base64" } }),
      gh("/git/blobs", { method: "POST", body: { content: thumb.b64, encoding: "base64" } }),
      gh("/git/blobs", { method: "POST", body: { content: next, encoding: "utf-8" } })
    ]);
    var tree = await gh("/git/trees", { method: "POST", body: { base_tree: commit.tree.sha, tree: [
      { path: "images/album/" + slug + ".jpg", mode: "100644", type: "blob", sha: blobs[0].sha },
      { path: "images/album/" + slug + "-thumb.jpg", mode: "100644", type: "blob", sha: blobs[1].sha },
      { path: "_data/album.yml", mode: "100644", type: "blob", sha: blobs[2].sha }
    ] } });
    var made = await gh("/git/commits", { method: "POST", body: {
      message: "Add album photo: " + f.title, tree: tree.sha, parents: [head] } });
    await gh("/git/refs/heads/" + branch, { method: "PATCH", body: { sha: made.sha } });
  }

  // Drop one entry from album.yml, leaving every other line as it is. Returns null if it isn't there.
  function dropEntry(yml, src) {
    var lines = yml.split("\n"), start = -1, end = lines.length;
    for (var i = 0; i < lines.length; i++) {
      if (!/^- /.test(lines[i])) continue;
      if (start !== -1) { end = i; break; }
      var m = /^- src:\s*(["']?)(.*?)\1\s*$/.exec(lines[i]);
      if (m && m[2] === src) start = i;
    }
    if (start === -1) return null;
    lines.splice(start, end - start);
    var out = lines.join("\n").replace(/\n*$/, "\n");
    return /^- /m.test(out) ? out : out + "[]\n"; // keep the file a valid, empty list
  }

  async function remove(src, name, setStatus) {
    setStatus("读取相册数据…");
    var branch = cfg.branch || "master";
    var head = (await gh("/git/ref/heads/" + branch)).object.sha;
    var got = await Promise.all([
      gh("/git/commits/" + head),
      gh("/contents/_data/album.yml?ref=" + head),
      gh("/contents/images/album?ref=" + head)
    ]);
    var next = dropEntry(new TextDecoder().decode(b64ToBytes(got[1].content.replace(/\s/g, ""))), src);
    if (next === null) throw new Error("相册里已经没有这张照片了，刷新页面看看");

    setStatus("从 GitHub 删除…");
    var blob = await gh("/git/blobs", { method: "POST", body: { content: next, encoding: "utf-8" } });
    var changes = [{ path: "_data/album.yml", mode: "100644", type: "blob", sha: blob.sha }];
    got[2].forEach(function (f) { // sha: null deletes; GitHub rejects it for a path that doesn't exist
      if (f.name === src + ".jpg" || f.name === src + "-thumb.jpg")
        changes.push({ path: "images/album/" + f.name, mode: "100644", type: "blob", sha: null });
    });
    var tree = await gh("/git/trees", { method: "POST", body: { base_tree: got[0].tree.sha, tree: changes } });
    var made = await gh("/git/commits", { method: "POST", body: {
      message: "Remove album photo: " + name, tree: tree.sha, parents: [head] } });
    await gh("/git/refs/heads/" + branch, { method: "PATCH", body: { sha: made.sha } });
  }

  /* ---- UI: a native <dialog>, styled to match the page ---- */
  var css = document.createElement("style");
  css.textContent =
    "#al-up{border:0;border-radius:18px;padding:26px 26px 22px;width:min(92vw,400px);box-shadow:0 20px 60px rgba(0,0,0,.28);" +
    "font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Helvetica Neue',Helvetica,Arial,'PingFang SC',sans-serif;color:#1d1d1f}" +
    "#al-up::backdrop{background:rgba(0,0,0,.45)}" +
    "#al-up h3{margin:0 0 14px;font-size:19px;font-weight:600;letter-spacing:-.016em}" +
    "#al-up label{display:block;margin:10px 0 4px;font-size:13px;color:#6e6e73}" +
    "#al-up input{box-sizing:border-box;width:100%;padding:9px 11px;border:1px solid #d2d2d7;border-radius:10px;font:inherit;font-size:15px;background:#fff;color:inherit}" +
    "#al-up input:focus{outline:2px solid #0071e3;outline-offset:-1px;border-color:transparent}" +
    "#al-up .al-row{display:flex;gap:10px;justify-content:flex-end;margin-top:18px}" +
    "#al-up button{border:0;border-radius:980px;padding:8px 18px;font:inherit;font-size:14px;cursor:pointer}" +
    "#al-up .al-go{background:#0071e3;color:#fff}#al-up .al-x{background:#f5f5f7;color:#1d1d1f}" +
    "#al-up button:disabled{opacity:.5;cursor:default}" +
    "#al-up .al-msg{min-height:1.3em;margin-top:12px;font-size:13px;color:#6e6e73}#al-up .al-msg.err{color:#d70015}#al-up .al-msg.ok{color:#1d8a3b}" +
    "#al-up p{margin:0;font-size:15px;line-height:1.45;overflow-wrap:anywhere}" +
    "#al-up .al-del{background:#d70015;color:#fff}" +
    "#al-up .al-manage{margin-right:auto;padding-left:0;padding-right:0;background:none;color:#d70015}" +
    ".al-item{position:relative}" +
    ".al-rm{position:absolute;z-index:2;top:8px;right:8px;width:36px;height:36px;padding:0;border:0;border-radius:50%;" +
    "background:rgba(215,0,21,.92);color:#fff;font:400 22px/36px -apple-system,BlinkMacSystemFont,sans-serif;text-align:center;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}" +
    ".al-rm:focus-visible{outline:2px solid #0071e3;outline-offset:2px}" +
    "#al-bar{position:fixed;z-index:30;left:50%;bottom:20px;transform:translateX(-50%);box-sizing:border-box;width:max-content;max-width:calc(100vw - 32px);" +
    "display:flex;align-items:center;gap:14px;padding:10px 10px 10px 18px;border-radius:22px;background:rgba(29,29,31,.94);color:#f5f5f7;" +
    "font:14px/1.4 -apple-system,BlinkMacSystemFont,'SF Pro Text','PingFang SC',sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.3)}" +
    "#al-bar span{overflow-wrap:anywhere}" +
    "#al-bar button{flex:none;border:0;border-radius:980px;padding:7px 16px;background:#0071e3;color:#fff;font:inherit;cursor:pointer}";
  document.head.appendChild(css);

  var dlg = document.createElement("dialog");
  dlg.id = "al-up";
  document.body.appendChild(dlg);

  function show(html) { dlg.innerHTML = html; if (!dlg.open) dlg.showModal(); }

  function passwordView() {
    show('<form id="al-pw"><h3>Album</h3><label for="al-pass">Password</label>' +
      '<input id="al-pass" type="password" autocomplete="off" autofocus>' +
      '<div class="al-msg" id="al-m"></div><div class="al-row"><button type="button" class="al-x">取消</button>' +
      '<button class="al-go">解锁</button></div></form>');
    var form = dlg.querySelector("#al-pw"), msg = dlg.querySelector("#al-m"), go = dlg.querySelector(".al-go");
    dlg.querySelector(".al-x").onclick = function () { dlg.close(); };
    form.onsubmit = async function (e) {
      e.preventDefault();
      go.disabled = true; msg.className = "al-msg"; msg.textContent = "验证中…";
      try {
        token = await decryptToken(dlg.querySelector("#al-pass").value);
        uploadView();
      } catch (err) {
        await new Promise(function (r) { setTimeout(r, 800); });
        msg.className = "al-msg err"; msg.textContent = "密码不对";
        go.disabled = false;
      }
    };
  }

  function uploadView() {
    var today = new Date().toISOString().slice(0, 10);
    show('<form id="al-f"><h3>上传照片</h3>' +
      '<label for="al-file">照片</label><input id="al-file" type="file" accept="image/*" required>' +
      '<label for="al-t">标题</label><input id="al-t" required maxlength="80">' +
      '<label for="al-p">地点（可选）</label><input id="al-p" maxlength="80">' +
      '<label for="al-d">日期（可选）</label><input id="al-d" type="date" value="' + today + '">' +
      '<label for="al-n">备注（可选，显示在大图里）</label><input id="al-n" maxlength="200">' +
      '<div class="al-msg" id="al-m"></div><div class="al-row"><button type="button" class="al-manage">删除照片</button>' +
      '<button type="button" class="al-x">关闭</button>' +
      '<button class="al-go">上传</button></div></form>');
    var form = dlg.querySelector("#al-f"), msg = dlg.querySelector("#al-m"), go = dlg.querySelector(".al-go");
    var fileEl = dlg.querySelector("#al-file"), dateEl = dlg.querySelector("#al-d");
    dlg.querySelector(".al-x").onclick = function () { dlg.close(); };
    var manage = dlg.querySelector(".al-manage");
    manage.onclick = function () { dlg.close(); startManage(); };
    fileEl.onchange = function () { // default the date to when the file was last modified
      if (fileEl.files[0] && fileEl.files[0].lastModified) dateEl.value = new Date(fileEl.files[0].lastModified).toISOString().slice(0, 10);
    };
    form.onsubmit = async function (e) {
      e.preventDefault();
      go.disabled = manage.disabled = true; msg.className = "al-msg";
      try {
        await upload({
          file: fileEl.files[0], title: dlg.querySelector("#al-t").value.trim(),
          place: dlg.querySelector("#al-p").value.trim(), date: dateEl.value,
          note: dlg.querySelector("#al-n").value.trim()
        }, function (s) { msg.textContent = s; });
        msg.className = "al-msg ok";
        msg.textContent = "已上传。GitHub Pages 约 1 分钟后更新，到时刷新页面即可。";
        form.reset(); dateEl.value = today; go.disabled = manage.disabled = false;
      } catch (err) {
        msg.className = "al-msg err"; msg.textContent = String(err.message || err);
        go.disabled = manage.disabled = false;
      }
    };
  }

  /* ---- Manage mode: a delete button on every photo, and a bar at the bottom to leave it ---- */
  var bar = null;

  function startManage() {
    if (bar) return;
    bar = document.createElement("div");
    bar.id = "al-bar";
    bar.innerHTML = '<span role="status">点照片右上角的 × 删除</span><button type="button">完成</button>';
    bar.querySelector("button").onclick = stopManage;
    document.body.appendChild(bar);
    document.querySelectorAll(".al-item[data-src]").forEach(function (fig) {
      var b = document.createElement("button");
      b.type = "button"; b.className = "al-rm"; b.textContent = "×";
      b.setAttribute("aria-label", "删除：" + photoName(fig));
      b.onclick = function () { deleteView(fig); };
      fig.appendChild(b); // next to the link, not inside it, so it doesn't open the lightbox
    });
  }

  function stopManage() {
    document.querySelectorAll(".al-rm").forEach(function (b) { b.remove(); });
    if (bar) bar.remove();
    bar = null;
  }

  function photoName(fig) {
    var t = fig.querySelector(".al-title");
    return (t && t.textContent.trim()) || fig.dataset.src;
  }

  function dropFigure(fig) {
    var $ = window.jQuery, link = fig.querySelector("a");
    var popup = $ && $(link).data("magnificPopup"); // the lightbox keeps its own list of photos
    if (popup && popup.items && popup.items.not) popup.items = popup.items.not(link);
    fig.remove();
  }

  function deleteView(fig) {
    var name = photoName(fig), busy = false;
    show('<form id="al-rmf"><h3>删除这张照片？</h3><p></p><div class="al-msg" id="al-m"></div>' +
      '<div class="al-row"><button type="button" class="al-x" autofocus>取消</button><button class="al-del">删除</button></div></form>');
    dlg.querySelector("p").textContent = "「" + name + "」会从相册移除。";
    var form = dlg.querySelector("#al-rmf"), msg = dlg.querySelector("#al-m");
    var go = dlg.querySelector(".al-del"), no = dlg.querySelector(".al-x");
    no.onclick = function () { dlg.close(); };
    dlg.oncancel = function (e) { if (busy) e.preventDefault(); }; // browsers honour this for the first Esc only
    form.onsubmit = async function (e) {
      e.preventDefault();
      if (busy) return;
      busy = go.disabled = no.disabled = true; msg.className = "al-msg";
      try {
        await remove(fig.dataset.src, name, function (s) { msg.textContent = s; });
        dropFigure(fig);
        if (bar) bar.querySelector("span").textContent = "已删除「" + name + "」，网站约 1 分钟后更新";
        busy = false;
        if (form.isConnected) dlg.close();
      } catch (err) {
        msg.className = "al-msg err"; msg.textContent = String(err.message || err);
        if (!form.isConnected) { // the dialog was closed meanwhile, so report it in the bar
          startManage();
          bar.querySelector("span").textContent = "「" + name + "」没有删除：" + msg.textContent;
        }
        busy = go.disabled = no.disabled = false;
      }
    };
  }

  dlg.addEventListener("close", function () { dlg.innerHTML = ""; dlg.oncancel = null; });
  title.addEventListener("click", function () { if (token) uploadView(); else passwordView(); });
})();
