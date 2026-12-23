const TEXT = new Set(['text', 'url', 'email', 'number', 'textarea']);

/** True when a reload would lose something: a typed non-search field, an open dialog, or anything marked data-unsaved (pending attachments). */
export function unsaved(doc: Document = document) {
  if (doc.querySelector('[role="dialog"], [data-unsaved]')) return true;
  return [...doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].some(
    (el) => !el.hasAttribute('data-ephemeral') && TEXT.has(el.type) && el.value.trim() !== '',
  );
}
