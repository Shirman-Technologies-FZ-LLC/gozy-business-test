(function () {
  'use strict';
  var nav = document.querySelector('[data-page="home"] .nav');
  if (nav) {
    var menu = nav.querySelector('.nav-menu');
    var links = nav.querySelector('.nav-links');
    var compact = window.matchMedia('(max-width: 1180px)');
    nav.insertBefore(menu, links);
    links.id = 'main-navigation';
    nav.classList.add('nav-ready');
    menu.setAttribute('aria-controls', 'main-navigation invite-link');
    function closeMenu(restoreFocus) {
      nav.classList.remove('open');
      menu.textContent = 'Menu';
      menu.setAttribute('aria-expanded', 'false');
      if (restoreFocus) menu.focus();
    }
    closeMenu(false);
    menu.addEventListener('click', function () {
      var open = !nav.classList.contains('open');
      nav.classList.toggle('open', open);
      menu.textContent = open ? 'Close' : 'Menu';
      menu.setAttribute('aria-expanded', String(open));
    });
    nav.querySelectorAll('a').forEach(function (link) {
      link.addEventListener('click', function () { closeMenu(false); });
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && nav.classList.contains('open')) closeMenu(true);
    });
    document.addEventListener('pointerdown', function (event) {
      if (nav.classList.contains('open') && !nav.contains(event.target)) closeMenu(false);
    });
    nav.addEventListener('focusout', function (event) {
      if (event.relatedTarget && !nav.contains(event.relatedTarget)) closeMenu(false);
    });
    compact.addEventListener('change', function () { closeMenu(false); });
  }

  // Without JavaScript the original section links remain visible.
  var contents = document.querySelector('[data-page="legal"] .side');
  if (contents) {
    var contentsButton = document.createElement('button');
    contents.id = 'page-sections';
    contents.classList.add('contents-ready');
    contentsButton.type = 'button';
    contentsButton.className = 'contents-toggle';
    contentsButton.textContent = 'On this page';
    contentsButton.setAttribute('aria-expanded', 'false');
    contentsButton.setAttribute('aria-controls', contents.id);
    contents.before(contentsButton);
    contentsButton.addEventListener('click', function () {
      var open = !contents.classList.contains('is-open');
      contents.classList.toggle('is-open', open);
      contentsButton.setAttribute('aria-expanded', String(open));
    });
    contents.querySelectorAll('a').forEach(function (link) {
      link.addEventListener('click', function () {
        contents.classList.remove('is-open');
        contentsButton.setAttribute('aria-expanded', 'false');
        var heading = document.getElementById(link.hash.slice(1));
        if (heading) {
          heading.setAttribute('tabindex', '-1');
          heading.focus({ preventScroll: true });
        }
      });
    });
  }
})();
