const icons = {
  overview:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  chat:'M3 4h18v13H9l-5 4v-4H3z',
  pending:'M12 3a9 9 0 1 0 .1 0 M12 7v5l3 2', promises:'M4 5h16v16H4z M4 10h16 M8 3v4 M16 3v4',
  transactions:'M3 7h17l-4-4 M20 17H4l4 4',
  documents:'M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8 M8 17h6', more:'M5 12h.2 M12 12h.2 M19 12h.2',
};

function addIcon(button, path) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  line.setAttribute('d', path);
  svg.append(line);
  button.prepend(svg);
}

export function installNavigation() {
  const nav = document.querySelector('nav[aria-label="Разделы"]');
  const tabs = [...nav.querySelectorAll('[data-view]')];
  const secondary = tabs.filter(button => !['overview', 'chat'].includes(button.dataset.view));
  const rail = document.querySelector('.wide-rail');
  const more = document.querySelector('#more-sections');
  const sheet = document.querySelector('#section-sheet');
  const links = sheet.querySelector('nav');
  const caption = document.createElement('span');
  caption.className = 'mobile-section-name';
  document.querySelector('.header-brand').append(caption);
  const compact = matchMedia('(max-width:800px)'), wide = matchMedia('(min-width:1001px)');
  for (const button of tabs) addIcon(button, icons[button.dataset.view]);
  addIcon(more, icons.more);

  function current(view) {
    caption.textContent = tabs.find(button => button.dataset.view === view)?.textContent || '';
    if (secondary.some(button => button.dataset.view === view)) more.setAttribute('aria-current', 'location');
    else more.removeAttribute('aria-current');
  }
  function syncSheet() {
    const open = compact.matches && history.state?.sectionSheet === true;
    if (open && !sheet.open) {
      sheet.showModal();
      (links.querySelector('[aria-current]') || links.querySelector('button')).focus();
    } else if (!open && sheet.open) sheet.close();
    more.setAttribute('aria-expanded', String(open));
  }
  function dismiss() {
    if (sheet.open && history.state?.sectionSheet) history.back();
  }
  more.onclick = () => {
    if (!history.state?.sectionSheet) history.pushState({sectionSheet:true}, '');
    syncSheet();
  };
  sheet.querySelector('#close-sections').onclick = dismiss;
  sheet.addEventListener('cancel', event => {event.preventDefault(); dismiss()});
  sheet.addEventListener('click', event => {
    if (event.target !== sheet) return;
    const bounds = sheet.getBoundingClientRect();
    if (event.clientY < bounds.top || event.clientX < bounds.left || event.clientX > bounds.right) dismiss();
  });
  // Replace the temporary sheet entry with the selected page, so Back returns
  // directly to the previous section. A second tap on the active page just dismisses.
  links.addEventListener('click', event => {
    const button = event.target.closest('[data-view]');
    if (!button || !sheet.open) return;
    if (button.hasAttribute('aria-current')) {
      event.stopPropagation();
      dismiss();
      return;
    }
    history.replaceState(null, '', '#' + button.dataset.view);
    syncSheet();
  }, {capture:true});
  window.addEventListener('popstate', syncSheet);
  function place() {
    if (compact.matches) {
      links.append(...secondary);
      nav.append(more);
      more.hidden = false;
      nav.classList.add('bottom-navigation');
      document.body.append(nav);
    } else {
      if (sheet.open) dismiss();
      more.remove();
      nav.classList.remove('bottom-navigation');
      nav.append(...tabs);
      if (wide.matches) rail.append(nav);
      else document.querySelector('header').insertBefore(nav, document.querySelector('#incoming'));
    }
    syncSheet();
  }
  compact.addEventListener('change', place);
  wide.addEventListener('change', place);
  place();

  // Safari can keep the layout viewport taller than the screen above the IME.
  const viewport = window.visualViewport;
  let restingHeight = window.innerHeight, restingWidth = window.innerWidth;
  function keyboardLayout() {
    const editing = document.activeElement?.matches('input:not([type=button]),textarea,[contenteditable=true]');
    if (!editing || window.innerWidth !== restingWidth) {
      restingWidth = window.innerWidth;
      restingHeight = window.innerHeight;
    }
    const keyboard = compact.matches && editing && viewport && viewport.scale === 1 &&
      Math.max(restingHeight, window.innerHeight) - viewport.height > 120;
    document.body.classList.toggle('screen-keyboard', Boolean(keyboard));
    if (keyboard) document.body.style.setProperty('--visible-page-height', (viewport.height + viewport.offsetTop) + 'px');
    else document.body.style.removeProperty('--visible-page-height');
  }
  viewport?.addEventListener('resize', keyboardLayout);
  viewport?.addEventListener('scroll', keyboardLayout);
  document.addEventListener('focusin', keyboardLayout);
  document.addEventListener('focusout', () => requestAnimationFrame(keyboardLayout));
  return current;
}
