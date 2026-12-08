// Some peer connection libraries have no restartIce, or have one that throws.
export const restartsIce = (pc) => {
  try { pc.restartIce(); return true; } catch { return false; }
};
