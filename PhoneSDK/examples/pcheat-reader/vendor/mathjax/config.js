// MathJax runs headless: no page typesetting, no menu, local SVG font paths so
// each formula rasterizes on its own (no external font files inside the SVG).
window.MathJax = {
  startup: { typeset: false },
  options: { enableMenu: false, enableAssistiveMml: false },
  svg: { fontCache: 'local' },
};
