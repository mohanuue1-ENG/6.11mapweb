(function () {
  var root = document.documentElement;
  try {
    var s = localStorage.getItem('611_theme_setting') || 'light';
    var dark = s === 'dark' || (s === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    root.classList.add(dark ? 'dark' : 'light');
  } catch (e) {
    root.classList.add('light');
  }
})();
