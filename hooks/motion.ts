// Read at the time of the interaction so open sessions follow OS changes.
export function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function motionScrollBehavior(requested: ScrollBehavior = "smooth"): ScrollBehavior {
  return requested === "smooth" && prefersReducedMotion() ? "instant" : requested;
}
