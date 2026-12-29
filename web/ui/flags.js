// Flag windows: where everything that is "up" is said, without anything moving.
//
// The old pages wrote warnings wherever there was room: a banner above
// everything, a coloured line under the number, a sentence in a status tile.
// Each one pushed the rest of the page around when it appeared.
//
// Here each screen has a fixed row of small windows, there from the first
// moment and never changing size. Each window is about one thing (the
// source, the face, the data). While all is well a window is empty and shows
// only its own name, faintly. When something is up, a flag drops into it: a
// striped tab and a few words ("REPLAY END", "FACE LOST 4 s", "NO PC").
// Stripes, not colours: the instrument's own parts carry no red or amber,
// those belong to the map.
//
// What a flag concerns should also freeze and dim (the numeral, the traces,
// the face): the caller does that; a flag only says why.

/**
 * el: an empty element. names: the windows, e.g. ["source", "face", "data"].
 * Returns { set(name, text | null), any() }.
 */
export function createFlags(el, names) {
  el.classList.add("flags");
  const windows = new Map();
  for (const name of names) {
    const w = document.createElement("div");
    w.className = "flag window";
    w.dataset.down = "0";
    w.innerHTML = `<span class="what engraved"></span><div class="down"><span></span></div>`;
    w.querySelector(".what").textContent = name;
    el.append(w);
    windows.set(name, w);
  }
  return {
    /** Drop a flag with these few words into a window, or (null) raise it again. Words are shown as written: "FACE LOST 4 s". */
    set(name, text) {
      const w = windows.get(name);
      if (!w) return;
      if (text) w.querySelector(".down span").textContent = text;
      w.dataset.down = text ? "1" : "0";
      w.setAttribute("aria-label", text ? `${name}: ${text}` : `${name}: nothing to report`);
    },
    any: () => [...windows.values()].some((w) => w.dataset.down === "1"),
  };
}
