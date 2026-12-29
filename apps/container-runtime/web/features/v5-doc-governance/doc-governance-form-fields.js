// Shared Pure-DOM Form Primitives for XuZhang Studio Document Compliance Drawer.
// Zero raw HTML injection, pure DOM nodes only.

import { h } from '../v5-shell/dom-utils.js'

export function createLabeledField(d, { id, label, hint = '', control }) {
  return h('div', { class: 'v5-dg-field' }, [
    h('label', { class: 'v5-dg-label', for: id, text: label }, [], d),
    control,
    hint ? h('p', { class: 'v5-dg-hint', text: hint }, [], d) : null,
  ], d)
}

export function createTextInput(d, { id, value = '', placeholder = '', onInput }) {
  const el = h('input', {
    id,
    type: 'text',
    class: 'v5-dg-input',
    placeholder,
    on: { input: (e) => onInput(e.target?.value ?? '') },
  }, [], d)
  el.value = String(value || '')
  return el
}

export function createTextArea(d, { id, value = '', placeholder = '', rows = 3, onInput }) {
  const el = h('textarea', {
    id,
    class: 'v5-dg-textarea',
    rows: String(rows),
    placeholder,
    on: { input: (e) => onInput(e.target?.value ?? '') },
  }, [], d)
  el.value = String(value || '')
  return el
}

export function createCheckItem(d, { id, label, checked, onChange }) {
  const box = h('input', {
    id,
    type: 'checkbox',
    class: 'v5-dg-checkbox',
    on: { change: (e) => onChange(Boolean(e.target?.checked)) },
  }, [], d)
  box.checked = Boolean(checked)
  return h('label', { class: 'v5-dg-check-label', for: id }, [
    box,
    h('span', { text: label }, [], d),
  ], d)
}
