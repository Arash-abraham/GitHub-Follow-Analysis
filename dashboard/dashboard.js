(function () {
  'use strict';

  const params = new URLSearchParams(window.location.search);
  const initialUser = params.get('user') || '';
  const mount = document.getElementById('analyzer-mount');

  if (mount && window.GHFollowAnalyzer) {
    window.GHFollowAnalyzer.mountStandalone(mount, initialUser);
  }
})();
