// Why the page could not start, in words somebody can act on.
//
// The browser's own words ("NotAllowedError: The request is not allowed by the user agent ...")
// say what happened inside the browser, not what to do. startProblem() turns the error into
//   { kind, short, title, steps }
//   short   one line, for the note under the picture (two lines of about 50 letters at most)
//   title   what happened      steps   what to do about it, in order
// A pure function, no page: tested in node (tests/js_startproblem.mjs).
//
// An error nobody foresaw keeps the browser's words: better odd words than none.

const RETRY = "Then tap Start again.";

const KINDS = {
  refused: {
    short: "The camera is not allowed for this page.",
    title: "The camera is not allowed.",
    steps: [
      "In Safari: open the page menu beside the address, then Website Settings, and set Camera to Allow.",
      "Opened from the home screen: close it fully and open it again. It should ask again.",
      RETRY,
    ],
  },
  busy: {
    short: "Another app is using the camera.",
    title: "The camera is in use.",
    steps: ["Close other apps and tabs that use the camera, a video call for example.", RETRY],
  },
  none: {
    short: "No camera was found.",
    title: "No camera was found.",
    steps: ["Open this page on a phone, or connect a camera.", "Under Setup, try the other camera.", RETRY],
  },
  insecure: {
    short: "The camera needs a secure (https) address.",
    title: "This address is not secure.",
    steps: [
      "A browser gives a page the camera only over https. Open the address that begins with https://.",
      "If the phone warns about the certificate, it does not trust it yet: see the setup steps in the README.",
    ],
  },
  files: {
    short: "The face tracking files are missing on the PC.",
    title: "The face tracking files are missing.",
    steps: ["On the PC, run: python -m pulsescape vendor", "Then reload this page."],
  },
  network: {
    short: "The PC stopped answering while the page was loading.",
    title: "The page did not load fully.",
    steps: ["Check that the PC's server is running and that the phone is on the same Wi-Fi.", "Then reload this page."],
  },
};

/** What a browser calls each problem (Safari and Chrome differ in which of these they use). */
const BY_NAME = {
  NotAllowedError: "refused", PermissionDeniedError: "refused", SecurityError: "refused",
  NotReadableError: "busy", TrackStartError: "busy", AbortError: "busy",
  NotFoundError: "none", DevicesNotFoundError: "none", OverconstrainedError: "none",
};

export function startProblem(err) {
  const name = err?.name ?? "Error";
  const said = String(err?.message ?? err ?? "").trim();
  let kind = BY_NAME[name] ?? null;
  if (/https/i.test(said) && /camera/i.test(said)) kind = "insecure"; // camera.js: no camera interface at all
  else if (/files are missing/i.test(said)) kind = "files"; // tracker.js
  else if (!kind && /load failed|failed to fetch|networkerror|network connection/i.test(said)) kind = "network"; // Safari, Chrome, Firefox
  if (kind) return { kind, ...KINDS[kind] };
  return {
    kind: "other",
    short: `Couldn't start: ${said || name}`,
    title: "The page could not start.",
    steps: [`The browser says: ${said || name}`, "Reload the page and try again."],
  };
}
