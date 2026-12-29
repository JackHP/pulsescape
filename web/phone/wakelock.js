// Keep the screen on while measuring (Safari stops the camera when the phone sleeps).

/** Returns a function that lets the screen sleep again (for when the page could not start after all). */
export function keepAwake(onChange) {
  if (!("wakeLock" in navigator)) {
    onChange("unsupported");
    return () => {};
  }
  let lock = null;
  let wanted = true;
  const acquire = async () => {
    try {
      const got = await navigator.wakeLock.request("screen");
      if (!wanted) { // let go of while the browser was still answering
        got.release().catch(() => {});
        return;
      }
      lock = got;
      onChange("on");
      got.addEventListener("release", () => onChange("off"));
    } catch (err) {
      onChange(`failed (${err.name})`);
    }
  };
  // The lock is released whenever the page is hidden; take it again on return.
  const onVisible = () => {
    if (document.visibilityState === "visible") acquire();
  };
  document.addEventListener("visibilitychange", onVisible);
  acquire();
  return () => {
    wanted = false;
    document.removeEventListener("visibilitychange", onVisible);
    lock?.release().catch(() => {});
    lock = null;
  };
}
