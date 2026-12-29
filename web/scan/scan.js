// Send a 3D scan of the face (a .glb file) from the phone to the PC.
//
// The file goes to this page's own server (the PC, over the home Wi-Fi) and
// nowhere else: pulsescape/scans.py keeps it in scans/. Nothing is read from
// the file here beyond its first four letters, which say whether it is a GLB
// file at all, so a wrong file is refused before a long upload, not after.
//
// The viewer page on the PC uses the same sendScan() for a file dropped there.

/** Is this a GLB file? Its first four bytes are the letters "glTF". */
export async function looksLikeGlb(file) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return head.length === 4 && String.fromCharCode(...head) === "glTF";
}

/**
 * Send the file to the PC. onProgress(fraction 0..1) while it goes.
 * Resolves with {name, size_mb}; rejects with an Error whose message can be shown.
 * (XMLHttpRequest, not fetch: it is the one that reports upload progress.)
 */
export function sendScan(file, onProgress = () => {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/scans");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (ev) => ev.lengthComputable && onProgress(ev.loaded / ev.total);
    xhr.onload = () => {
      let answer = null;
      try {
        answer = JSON.parse(xhr.responseText);
      } catch { /* not JSON: handled below */ }
      if (xhr.status === 200 && answer?.name) resolve(answer);
      else reject(new Error(answer?.error ?? `the PC answered ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("the PC could not be reached (same Wi-Fi? server running?)"));
    xhr.onabort = () => reject(new Error("stopped"));
    xhr.send(file);
  });
}

// ---- the phone's page (web/scan/index.html) ------------------------------------------------------------

const input = typeof document !== "undefined" ? document.getElementById("file") : null;
if (input && document.getElementById("state")) {
  const state = document.getElementById("state");
  const bar = document.getElementById("bar");
  const fill = document.getElementById("fill");
  const say = (text, cls = "dim") => {
    state.textContent = text;
    state.className = cls;
  };
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.value = ""; // so the same file can be chosen again after a failure
    if (!file) return;
    const mb = (file.size / 1e6).toFixed(1);
    if (!(await looksLikeGlb(file))) {
      return say(`“${file.name}” is not a GLB file. In the scanning app choose Export, then GLB.`, "bad");
    }
    bar.hidden = false;
    fill.style.width = "0";
    say(`Sending ${mb} MB to the PC…`);
    try {
      const answer = await sendScan(file, (f) => {
        fill.style.width = `${(f * 100).toFixed(0)}%`;
        say(`Sending ${mb} MB to the PC… ${(f * 100).toFixed(0)}%`);
      });
      fill.style.width = "100%";
      say(`Arrived on the PC: ${answer.size_mb} MB (kept as ${answer.name}). ` +
        "Now open the viewer on the PC and choose it under Shape.", "ok");
    } catch (err) {
      say(`Not sent: ${err.message}.`, "bad");
    }
  });
}
