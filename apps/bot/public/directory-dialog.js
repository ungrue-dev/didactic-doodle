import {openDismissibleDialog} from './dialog.js';

export function directoryDialog(row, kind, title) {
  const section = document.createElement('section');
  section.className = 'directory-offer';
  section.dataset.directory = kind;
  const trigger = document.createElement('button');
  trigger.className = 'directory-trigger';
  trigger.type = 'button';
  trigger.textContent = 'Открыть справочник';
  trigger.setAttribute('aria-haspopup', 'dialog');
  const dialog = document.createElement('dialog');
  dialog.className = 'counterparty-dialog ' + kind;
  dialog.setAttribute('aria-label', title);
  const header = document.createElement('div');
  header.className = 'directory-heading';
  const heading = document.createElement('h2');
  heading.textContent = title;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Закрыть';
  close.setAttribute('aria-label', 'Закрыть справочник');
  close.onclick = () => dialog.close();
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      dialog.close();
    }
  });
  header.append(heading, close);
  const body = document.createElement('div');
  body.className = 'directory-content';
  dialog.append(header, body);
  section.append(trigger, dialog);
  row.append(section);
  function open() {
    if (!trigger.checkVisibility() || dialog.open) return;
    openDismissibleDialog(dialog);
    const first=body.querySelector('.identity-choices:not([hidden]) button')??body.querySelector('input:not(:disabled)');
    first?.focus({preventScroll:true});
  }
  trigger.onclick = open;
  return {section, trigger, dialog, body, open};
}
