// Pure safe DOM & SVG helpers for XuZhang V5 Shell (`v5-shell`).
// Constructs every node strictly via createElement/createElementNS and textContent to prevent XSS.

const SVG_NS = 'http://www.w3.org/2000/svg'

export function resolveDoc(docOverride) {
  return docOverride || (typeof document !== 'undefined' ? document : null)
}

export function resolveWin(winOverride) {
  return winOverride || (typeof window !== 'undefined' ? window : null)
}

export function h(tag, attrs = null, children = [], docOverride = null) {
  const doc = resolveDoc(docOverride)
  if (!doc) return null
  const el = doc.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue
      if (key === 'className' || key === 'class') {
        el.className = String(val)
      } else if (key === 'text') {
        el.textContent = String(val)
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== undefined && dv !== null) {
            el.dataset[dk] = String(dv)
          }
        }
      } else if (key === 'style' && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv !== undefined && sv !== null) {
            el.style[sk] = String(sv)
          }
        }
      } else if (key === 'on' && typeof val === 'object') {
        for (const [evtName, handler] of Object.entries(val)) {
          if (typeof handler === 'function') {
            el.addEventListener(evtName, handler)
          }
        }
      } else if (key === 'disabled' || key === 'checked' || key === 'hidden' || key === 'multiple') {
        el[key] = Boolean(val)
        if (val) el.setAttribute(key, '')
      } else if (key === 'type' || key === 'id' || key === 'value' || key === 'placeholder' || key === 'href' || key === 'title' || key === 'name' || key === 'autocomplete') {
        el[key] = String(val)
        el.setAttribute(key, String(val))
      } else {
        el.setAttribute(key, val === true ? '' : String(val))
      }
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      el.appendChild(doc.createTextNode(String(child)))
    } else {
      el.appendChild(child)
    }
  }
  return el
}

export function svgEl(tag, attrs = null, children = [], docOverride = null) {
  const doc = resolveDoc(docOverride)
  if (!doc) return null
  const el = typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag)
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue
      if (key === 'className' || key === 'class') {
        el.setAttribute('class', String(val))
      } else {
        el.setAttribute(key, String(val))
      }
    }
  }
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child) el.appendChild(child)
  }
  return el
}

export function clearEl(node) {
  if (!node) return
  if (typeof node.replaceChildren === 'function') {
    node.replaceChildren()
  } else {
    node.textContent = ''
  }
}

export function createBrandMarkSvg(className = 'v5-brand-mark', docOverride = null) {
  return svgEl(
    'svg',
    { class: className, viewBox: '0 0 28 28', 'aria-hidden': 'true' },
    [
      svgEl('rect', { width: '28', height: '28', rx: '7', fill: '#151320' }, [], docOverride),
      svgEl(
        'path',
        {
          d: 'M9 7.5h7.6l3.4 3.4v9.6H9z',
          fill: 'none',
          stroke: '#C4BCEA',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
        [],
        docOverride,
      ),
      svgEl(
        'path',
        {
          d: 'M16.6 7.5v3.4H20',
          fill: 'none',
          stroke: '#C4BCEA',
          'stroke-width': '1.35',
          'stroke-linejoin': 'round',
        },
        [],
        docOverride,
      ),
      svgEl(
        'path',
        {
          d: 'M11.6 14.4h5.8M11.6 17.2h3.9',
          fill: 'none',
          stroke: '#F5F3FA',
          'stroke-width': '1.35',
          'stroke-linecap': 'round',
        },
        [],
        docOverride,
      ),
    ],
    docOverride,
  )
}

export function createCloseSvg(className = 'v5-ico', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 20 20',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.65',
      'stroke-linecap': 'round',
      'aria-hidden': 'true',
    },
    [svgEl('path', { d: 'M5.5 5.5l9 9M14.5 5.5l-9 9' }, [], docOverride)],
    docOverride,
  )
}

export function createEyeSvg(visible = false, docOverride = null) {
  const children = [
    svgEl('path', { d: 'M2.2 10s2.8-5 7.8-5 7.8 5 7.8 5-2.8 5-7.8 5-7.8-5-7.8-5z' }, [], docOverride),
    svgEl('circle', { cx: '10', cy: '10', r: '2.2' }, [], docOverride),
  ]
  if (visible) {
    children.push(svgEl('path', { d: 'M3.5 16.5L16.5 3.5' }, [], docOverride))
  }
  return svgEl(
    'svg',
    {
      viewBox: '0 0 20 20',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    children,
    docOverride,
  )
}

export function createBellSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      viewBox: '0 0 20 20',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M15 7.5a5 5 0 0 0-10 0c0 4.2-1.8 5.6-1.8 5.6h13.6S15 11.7 15 7.5z' }, [], docOverride),
      svgEl('path', { d: 'M8.4 16a1.8 1.8 0 0 0 3.2 0' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createSidebarToggleSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      width: '13',
      height: '13',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'aria-hidden': 'true',
    },
    [
      svgEl('rect', { x: '1.8', y: '2.5', width: '12.4', height: '11', rx: '2' }, [], docOverride),
      svgEl('path', { d: 'M6 2.5v11' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createSearchSvg(className = 'v5-search-ico', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('circle', { cx: '7', cy: '7', r: '4.5' }, [], docOverride),
      svgEl('path', { d: 'M10.6 10.6L14 14' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createDocMiniSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      width: '12',
      height: '12',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M4 2.2h5.2L12 5v8.8H4V2.2z' }, [], docOverride),
      svgEl('path', { d: 'M9.2 2.2V5H12M6.2 8.5h3.6M6.2 11h2.4', 'stroke-linecap': 'round' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createTreeChevronSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      class: 'v5-tree-chevron-svg',
      width: '10',
      height: '10',
      viewBox: '0 0 12 12',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.6',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [svgEl('path', { d: 'M4.25 2.5L7.75 6L4.25 9.5' }, [], docOverride)],
    docOverride,
  )
}

export function createTreeFolderSvg(expanded = false, docOverride = null) {
  const cls = `v5-tree-folder-ico${expanded ? ' is-open' : ''}`
  if (expanded) {
    return svgEl(
      'svg',
      {
        class: cls,
        width: '14',
        height: '14',
        viewBox: '0 0 16 16',
        fill: 'none',
        'aria-hidden': 'true',
      },
      [
        svgEl(
          'path',
          {
            d: 'M1.75 4.25A1.5 1.5 0 0 1 3.25 2.75h2.85c.44 0 .86.2 1.15.54l.72.86h4.53a1.5 1.5 0 0 1 1.5 1.5v1.15H3.1c-.62 0-1.15.42-1.35 1.02V4.25z',
            fill: '#E4DEF6',
            stroke: '#5B4D96',
            'stroke-width': '1.2',
            'stroke-linejoin': 'round',
          },
          [],
          docOverride,
        ),
        svgEl(
          'path',
          {
            d: 'M1.8 7.55a1.25 1.25 0 0 1 1.23-1.05h10.42a1.1 1.1 0 0 1 1.08 1.34l-.92 4.22a1.45 1.45 0 0 1-1.42 1.14H3.18a1.38 1.38 0 0 1-1.38-1.38V7.55z',
            fill: '#EDE9F8',
            stroke: '#5B4D96',
            'stroke-width': '1.25',
            'stroke-linejoin': 'round',
          },
          [],
          docOverride,
        ),
      ],
      docOverride,
    )
  }

  return svgEl(
    'svg',
    {
      class: cls,
      width: '14',
      height: '14',
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
    },
    [
      svgEl(
        'path',
        {
          d: 'M1.75 4.25A1.5 1.5 0 0 1 3.25 2.75h2.85c.44 0 .86.2 1.15.54l.72.86h4.78a1.5 1.5 0 0 1 1.5 1.5v6.05a1.5 1.5 0 0 1-1.5 1.5h-9.5a1.5 1.5 0 0 1-1.5-1.5V4.25z',
          fill: '#EDE9F8',
          stroke: '#5B4D96',
          'stroke-width': '1.25',
          'stroke-linejoin': 'round',
        },
        [],
        docOverride,
      ),
      svgEl(
        'path',
        {
          d: 'M2.15 6.05h11.7',
          stroke: '#5B4D96',
          'stroke-opacity': '0.24',
          'stroke-width': '1',
        },
        [],
        docOverride,
      ),
    ],
    docOverride,
  )
}

export function createTreeFileSvg(filename = '', docOverride = null) {
  const name = String(filename || '').trim().toLowerCase()
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot) : ''

  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
    return svgEl(
      'svg',
      {
        class: 'v5-tree-file-ico is-sheet',
        width: '13',
        height: '13',
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.3',
        'stroke-linejoin': 'round',
        'aria-hidden': 'true',
      },
      [
        svgEl('rect', { x: '2.75', y: '2.5', width: '10.5', height: '11', rx: '1.5' }, [], docOverride),
        svgEl('path', { d: 'M2.75 6.1h10.5M2.75 9.7h10.5M6.8 6.1v7.4' }, [], docOverride),
      ],
      docOverride,
    )
  }

  if (ext === '.pdf') {
    return svgEl(
      'svg',
      {
        class: 'v5-tree-file-ico is-pdf',
        width: '13',
        height: '13',
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.3',
        'stroke-linejoin': 'round',
        'aria-hidden': 'true',
      },
      [
        svgEl('path', { d: 'M3.75 2.25h5.35l3.15 3.15v8.35H3.75V2.25z' }, [], docOverride),
        svgEl('path', { d: 'M9.1 2.25V5.4h3.15', 'stroke-linecap': 'round' }, [], docOverride),
        svgEl('path', { d: 'M5.75 8.85h4.5M5.75 11.2h2.75', 'stroke-linecap': 'round' }, [], docOverride),
      ],
      docOverride,
    )
  }

  return svgEl(
    'svg',
    {
      class: 'v5-tree-file-ico',
      width: '13',
      height: '13',
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.3',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M3.75 2.25h5.35l3.15 3.15v8.35H3.75V2.25z' }, [], docOverride),
      svgEl('path', { d: 'M9.1 2.25V5.4h3.15M5.75 8.65h4.5M5.75 11.1h2.9', 'stroke-linecap': 'round' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createArchiveMiniSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('rect', { x: '2', y: '2.5', width: '12', height: '3', rx: '1' }, [], docOverride),
      svgEl('path', { d: 'M3.2 5.5v7a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1v-7M6.5 8.5h3' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createTrashMiniSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.4',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M2.8 4.4h10.4M6 2.6h4M4.2 4.4l.7 8.4a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.4' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createTraySvg(className = 'v5-drop-band-ico', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 18 18',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M2.6 10.8l1.6-5.6a1.4 1.4 0 0 1 1.35-1h6.9a1.4 1.4 0 0 1 1.35 1l1.6 5.6v2.8a1.4 1.4 0 0 1-1.4 1.4H4a1.4 1.4 0 0 1-1.4-1.4v-2.8z' }, [], docOverride),
      svgEl('path', { d: 'M2.6 10.8h3.8l1.2 1.8h2.8l1.2-1.8h3.8' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createPenSvg(className = 'v5-cold-alt-ico', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 18 18',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M12.6 2.8l2.6 2.6-8.6 8.6-3.4.8.8-3.4 8.6-8.6z' }, [], docOverride),
      svgEl('path', { d: 'M10.8 4.6l2.6 2.6' }, [], docOverride),
    ],
    docOverride,
  )
}

export function createFolderDropGlyphSvg(className = 'v5-drop-veil-glyph', docOverride = null) {
  return svgEl(
    'svg',
    {
      class: className,
      viewBox: '0 0 28 28',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.35',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M4.5 9.5a2 2 0 0 1 2-2h5.2l2.1 2.2h7.7a2 2 0 0 1 2 2v9.3a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V9.5z' }, [], docOverride),
      svgEl('path', { d: 'M14 12.8v6.2M11.4 16.4L14 19l2.6-2.6' }, [], docOverride),
    ],
    docOverride,
  )
}

/**
 * Bespoke 4-icon fanning file-cluster SVG motif (176x68) from DESIGN.md §3.4 (`journey-01-empty-workspace.png`).
 * Soft #F2EFF8 ground ellipse + tilted PDF (-11deg), Word (-4deg), Excel/Scan (+11deg) flanking central #F5F3FA folder.
 */
export function createFileClusterMotifSvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      class: 'v5-cold-motif',
      viewBox: '0 0 176 68',
      fill: 'none',
      'aria-hidden': 'true',
    },
    [
      svgEl('ellipse', { cx: '88', cy: '61', rx: '56', ry: '3.2', fill: '#F2EFF8' }, [], docOverride),
      svgEl(
        'g',
        { transform: 'translate(26 16) rotate(-11 16 20)' },
        [
          svgEl('rect', { x: '0.7', y: '0.7', width: '31', height: '39', rx: '4.5', fill: '#FFFFFF', stroke: '#CFC9E2', 'stroke-width': '1.35' }, [], docOverride),
          svgEl('path', { d: 'M22 1v8h9', stroke: '#CFC9E2', 'stroke-width': '1.2', 'stroke-linejoin': 'round' }, [], docOverride),
          svgEl('path', { d: 'M7.5 16.5h12M7.5 22h16M7.5 27.5h10', stroke: '#A69EC2', 'stroke-width': '1.35', 'stroke-linecap': 'round' }, [], docOverride),
          svgEl('rect', { x: '7.5', y: '7.5', width: '9', height: '4', rx: '1.2', fill: '#EFEBF7' }, [], docOverride),
        ],
        docOverride,
      ),
      svgEl(
        'g',
        { transform: 'translate(46 9) rotate(-4 16 20)' },
        [
          svgEl('rect', { x: '0.7', y: '0.7', width: '32', height: '41', rx: '4.5', fill: '#FAF9FD', stroke: '#C5BDDD', 'stroke-width': '1.3' }, [], docOverride),
          svgEl('path', { d: 'M8 15h15M8 20.5h15M8 26h11', stroke: '#B6AED1', 'stroke-width': '1.3', 'stroke-linecap': 'round' }, [], docOverride),
        ],
        docOverride,
      ),
      svgEl(
        'g',
        { transform: 'translate(116 15) rotate(11 16 20)' },
        [
          svgEl('rect', { x: '0.7', y: '0.7', width: '31', height: '39', rx: '4.5', fill: '#FFFFFF', stroke: '#CFC9E2', 'stroke-width': '1.35' }, [], docOverride),
          svgEl('rect', { x: '6.5', y: '8', width: '18', height: '12', rx: '2', fill: '#F5F3FA', stroke: '#B9B0D6', 'stroke-width': '1.15' }, [], docOverride),
          svgEl('circle', { cx: '11.2', cy: '12.2', r: '1.4', fill: '#9E94C4' }, [], docOverride),
          svgEl('path', { d: 'M8 18.5l4.2-4 3 2.8 2.8-3 4.5 4.2', stroke: '#9E94C4', 'stroke-width': '1.15', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [], docOverride),
          svgEl('path', { d: 'M6.5 26h18M6.5 31h12M15.5 23.5v10', stroke: '#C5BDDD', 'stroke-width': '1.15', 'stroke-linecap': 'round' }, [], docOverride),
        ],
        docOverride,
      ),
      svgEl(
        'g',
        { transform: 'translate(59 13)' },
        [
          svgEl(
            'path',
            {
              d: 'M2 10.5C2 7.5 4.2 5.5 7 5.5h15.2l4.4 4.8H51c2.8 0 5 2 5 5V40c0 2.8-2.2 5-5 5H7c-2.8 0-5-2.2-5-5V10.5z',
              fill: '#F5F3FA',
              stroke: '#5B4D96',
              'stroke-width': '1.55',
              'stroke-linejoin': 'round',
            },
            [],
            docOverride,
          ),
          svgEl('path', { d: 'M2.5 16.5h53', stroke: '#5B4D96', 'stroke-opacity': '0.22', 'stroke-width': '1.2' }, [], docOverride),
          svgEl('path', { d: 'M29 23.2v12.4M24.2 31.2L29 36l4.8-4.8', stroke: '#5B4D96', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }, [], docOverride),
        ],
        docOverride,
      ),
    ],
    docOverride,
  )
}

export function createFormatIconSvg(kind, docOverride = null) {
  const base = {
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.45',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  }
  if (kind === 'folder') {
    return svgEl('svg', base, [
      svgEl('path', { d: 'M2 4.5a1.5 1.5 0 0 1 1.5-1.5h3.2l1.4 1.5h4.4A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7z' }, [], docOverride),
    ], docOverride)
  }
  if (kind === 'pdf') {
    return svgEl('svg', base, [
      svgEl('path', { d: 'M4 2.2h5.2L12 5v8.8H4V2.2z' }, [], docOverride),
      svgEl('path', { d: 'M9.2 2.2V5H12M6.2 8.8h3.6M6.2 11.2h2.4', 'stroke-linecap': 'round' }, [], docOverride),
    ], docOverride)
  }
  if (kind === 'word') {
    return svgEl('svg', base, [
      svgEl('path', { d: 'M3.5 2.5h9v11h-9v-11z' }, [], docOverride),
      svgEl('path', { d: 'M6 6h4M6 8.5h4M6 11h2.6', 'stroke-linecap': 'round' }, [], docOverride),
    ], docOverride)
  }
  if (kind === 'excel') {
    return svgEl('svg', base, [
      svgEl('rect', { x: '2.5', y: '2.8', width: '11', height: '10.4', rx: '1.6' }, [], docOverride),
      svgEl('path', { d: 'M2.5 6.4h11M2.5 9.8h11M6.6 2.8v10.4' }, [], docOverride),
    ], docOverride)
  }
  return svgEl('svg', { ...base, 'stroke-linecap': 'round' }, [
    svgEl('rect', { x: '2.2', y: '3', width: '11.6', height: '10', rx: '1.8' }, [], docOverride),
    svgEl('circle', { cx: '5.8', cy: '6.4', r: '1' }, [], docOverride),
    svgEl('path', { d: 'M2.8 11.2l3-2.9 2.2 2.1 2.2-2.3 3 3.1' }, [], docOverride),
  ], docOverride)
}

export function deriveUserMonogram(me) {
  if (!me || !me.authenticated) return '登'
  const raw = String(me.name || me.username || me.subject || '').trim()
  if (!raw || me.isGuest) return '访'
  const cleaned = raw.replace(/^(?:loc_|usr_|gst_)/i, '').trim()
  const ch = (cleaned[0] || raw[0] || 'U').toUpperCase()
  return ch
}

export function createTreeActionSvg(name, size = 13, docOverride = null) {
  const paths = {
    upload: ['M8 10.5V2.8', 'M5.2 5.6L8 2.8l2.8 2.8', 'M2.5 10.5v2.2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2.2'],
    'folder-plus': ['M2 4.3A1.3 1.3 0 0 1 3.3 3h2.8l1.2 1.4h5.4A1.3 1.3 0 0 1 14 5.7v6a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 11.7V4.3z', 'M8 6.8v4', 'M6 8.8h4'],
    'collapse-all': ['M4.5 6.5L8 3.5l3.5 3', 'M4.5 12.5L8 9.5l3.5 3'],
    more: ['M3.5 8a1 1 0 1 0 2 0 1 1 0 0 0-2 0', 'M7 8a1 1 0 1 0 2 0 1 1 0 0 0-2 0', 'M10.5 8a1 1 0 1 0 2 0 1 1 0 0 0-2 0'],
    edit: ['M10.8 2.6l2.6 2.6-7.6 7.6-3.2.7.7-3.2 7.5-7.7z', 'M9.2 4.2l2.6 2.6'],
    move: ['M2.5 5.2A1.2 1.2 0 0 1 3.7 4h2.5l1.2 1.3h4.9a1.2 1.2 0 0 1 1.2 1.2v5.3A1.2 1.2 0 0 1 12.3 13H3.7a1.2 1.2 0 0 1-1.2-1.2V5.2z', 'M6.5 9h3.5', 'M8.5 7.2L10.3 9l-1.8 1.8'],
    trash: ['M2.8 4.4h10.4', 'M6 2.6h4', 'M4.2 4.4l.7 8.4a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.7-8.4'],
    restore: ['M3.2 7.2A5 5 0 1 1 4.4 11.4', 'M3.2 3.8v3.4h3.4'],
    replace: ['M3 6.2A5 5 0 0 1 12.2 4.6', 'M12.5 2.5v2.6H9.9', 'M13 9.8a5 5 0 0 1-9.2 1.6', 'M3.5 13.5v-2.6h2.6'],
    history: ['M8 4.5V8l2.5 1.6', 'M3.1 7.6a5 5 0 1 1 .9 3.6', 'M2.5 4.8v3h3'],
    copy: ['M5.8 5.8h7.4v7.4H5.8z', 'M3.2 10.2V3.2h7'],
    alert: ['M8 2.4L14 13H2L8 2.4z', 'M8 6.4v3.1', 'M8 11.3h.01'],
    check: ['M3.2 8.4l3 3 6.6-6.8'],
    'link-ref': ['M6.6 9.4l2.8-2.8', 'M9 4.4l1.3-1.3a2.4 2.4 0 0 1 3.4 3.4L12.4 7.8', 'M7 11.6l-1.3 1.3a2.4 2.4 0 0 1-3.4-3.4l1.3-1.3'],
    lock: ['M4.2 7.5h7.6a1.1 1.1 0 0 1 1.1 1.1v4.2a1.1 1.1 0 0 1-1.1 1.1H4.2a1.1 1.1 0 0 1-1.1-1.1V8.6a1.1 1.1 0 0 1 1.1-1.1z', 'M5.5 7.5V5.4a2.5 2.5 0 0 1 5 0v2.1'],
    'split-proj': ['M2.8 4.2h4.4v7.6H2.8z', 'M9.2 8h4', 'M11.3 5.8L13.5 8l-2.2 2.2'],
    'promote-lib': ['M8 10.2V3', 'M5.2 5.8L8 3l2.8 2.8', 'M3 12.8h10'],
    plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
    'list-check': ['M3 5l1.3 1.3L6.8 3.8', 'M8.5 5h4.8', 'M3 10.5l1.3 1.3 2.5-2.5', 'M8.5 10.5h4.8'],
    x: ['M4.2 4.2l7.6 7.6', 'M11.8 4.2l-7.6 7.6'],
  }
  const dList = paths[name] || paths.more
  return svgEl(
    'svg',
    {
      class: `v5-tree-act-ico is-${name}`,
      width: String(size),
      height: String(size),
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    dList.map((d) => svgEl('path', { d }, [], docOverride)),
    docOverride,
  )
}

export function formatRelativeTimeZh(iso, nowMs = Date.now()) {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDays = Math.floor(diffHr / 24)
  if (diffDays === 1) {
    const d = new Date(ts)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `昨天 ${hh}:${mm}`
  }
  if (diffDays < 7) return `${diffDays} 天前`
  const d = new Date(ts)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
