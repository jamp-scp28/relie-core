/**
 * Zero-build hyperscript DOM helper.
 * Supports tag strings, function components, Fragment, props/events/styles, and nested children.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g', 'defs', 'marker']);

export const Fragment = Symbol('Fragment');

function isDomNode(val) {
  return val != null && typeof val === 'object' && typeof val.nodeType === 'number';
}

function isPropsObject(val) {
  return val != null && typeof val === 'object' && !Array.isArray(val) && !isDomNode(val);
}

function appendChild(parent, child, doc) {
  if (child === null || child === undefined || typeof child === 'boolean') return;
  if (Array.isArray(child)) {
    for (const item of child) appendChild(parent, item, doc);
    return;
  }
  if (isDomNode(child)) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(doc.createTextNode(String(child)));
}

function applyProps(el, props) {
  if (!props) return;
  for (const [key, val] of Object.entries(props)) {
    if (key === 'key' || key === 'children') continue;

    if (key === 'ref' && typeof val === 'function') {
      val(el);
      continue;
    }

    if (key === 'html' && typeof val === 'string') {
      el.innerHTML = val;
      continue;
    }

    if (key === 'dangerouslySetInnerHTML' && val && typeof val.__html === 'string') {
      el.innerHTML = val.__html;
      continue;
    }

    if (key === 'class' || key === 'className') {
      const cls = Array.isArray(val) ? val.filter(Boolean).join(' ') : val;
      if (cls != null && cls !== false) {
        if (el.namespaceURI === SVG_NS) el.setAttribute('class', String(cls));
        else el.className = String(cls);
      }
      continue;
    }

    if (key === 'style') {
      if (typeof val === 'string') {
        el.style.cssText = val;
      } else if (val && typeof val === 'object') {
        for (const [sk, sv] of Object.entries(val)) {
          if (sv != null) el.style[sk] = sv;
        }
      }
      continue;
    }

    if (key === 'dataset' && val && typeof val === 'object') {
      for (const [dk, dv] of Object.entries(val)) {
        if (dv != null) el.dataset[dk] = String(dv);
      }
      continue;
    }

    if (key.startsWith('on') && typeof val === 'function') {
      const eventName = key.slice(2).toLowerCase();
      el.addEventListener(eventName, val);
      continue;
    }

    if (val === false || val === null || val === undefined) {
      if (key in el && typeof el[key] === 'boolean') el[key] = false;
      continue;
    }

    if (val === true) {
      el.setAttribute(key, '');
      if (key in el && typeof el[key] === 'boolean') el[key] = true;
      continue;
    }

    if (key === 'value' && 'value' in el) {
      el.value = String(val);
    }
    el.setAttribute(key, String(val));
  }
}

/**
 * Create a DOM element, DocumentFragment, or invoke a component function.
 * @param {string | Function | symbol} tag
 * @param {Record<string, any> | null} [props]
 * @param {...any} kids
 * @returns {Node}
 */
export function h(tag, props, ...kids) {
  const doc = globalThis.document;
  let actualProps = props;
  let children = kids;

  if (!isPropsObject(props)) {
    actualProps = null;
    if (props !== undefined) children = [props, ...kids];
  }

  if (typeof tag === 'function') {
    return tag({ ...(actualProps ?? {}), children });
  }

  if (!doc) {
    throw new Error('h() requires a global document');
  }

  if (tag === Fragment) {
    const frag = doc.createDocumentFragment();
    appendChild(frag, children, doc);
    return frag;
  }

  const el =
    SVG_TAGS.has(tag) && typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
  applyProps(el, actualProps);
  appendChild(el, children, doc);
  return el;
}

/**
 * Replace the contents of `container` with `node`.
 */
export function mount(container, node) {
  container.replaceChildren(node);
  return container;
}
