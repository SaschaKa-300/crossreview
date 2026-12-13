// Fixed strokes stay legible in the narrow pane controls and at fractional display scales.
const paths = {
  more: 'M4 12h1m6.5 0h1m6.5 0h1',
  inbox: 'M3 13L6 4H18L21 13V20H3ZM3 13H8L10 16H14L16 13H21',
  claude: 'M12 2V22M2 12H22M7 3L17 21M3 7L21 17M3 17L21 7M7 21L17 3',
  codex: 'M4 7L10 12L4 17M12 17H20',
  agy: 'M2 18C10 18 7 5 12 5S14 18 22 18',
  clock: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12M12 7V12L16 14',
  sidebar: 'M3 5Q3 3 5 3H19Q21 3 21 5V19Q21 21 19 21H5Q3 21 3 19ZM9 3V21',
  columns: 'M3 5Q3 3 5 3H19Q21 3 21 5V19Q21 21 19 21H5Q3 21 3 19ZM9 3V21M15 3V21',
  expand: 'M4 10V4H10M14 4H20V10M20 14V20H14M10 20H4V14',
  settings: 'M10 2H14L15 5L17 6L20 5.5L22 9L20 11V13L22 15L20 18.5L17 18L15 19L14 22H10L9 19L7 18L4 18.5L2 15L4 13V11L2 9L4 5.5L7 6L9 5ZM15.5 12A3.5 3.5 0 1 1 8.5 12A3.5 3.5 0 1 1 15.5 12Z',
  terminal: 'M4 5L11 12L4 19M13 19H21',
  retry: 'M3.5 11A8.5 8.5 0 1 1 5 17M3.5 4V11H10',
  threads: 'M4 4H20Q21 4 21 6V16Q21 18 19 18H9L4 21V18Q2 18 2 16V6Q2 4 4 4ZM7 9H16M7 13H13',
  branch: 'M6 3V15M9 18A3 3 0 1 0 3 18A3 3 0 1 0 9 18M21 6A3 3 0 1 0 15 6A3 3 0 1 0 21 6M18 9Q18 16 9 17',
  folder: 'M2 6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18ZM2 10H22',
  file: 'M5 2H14L19 7V22H5ZM14 2V8H19M9 12H15M9 16H13',
  code: 'M7 7L2 12L7 17M17 7L22 12L17 17M14 4L10 20',
  down: 'M6 9L12 15L18 9',
  right: 'M9 6L15 12L9 18',
  edit: 'M4 16L16 4Q18 2 20 4Q22 6 20 8L8 20L3 21ZM14 6L18 10',
  plus: 'M5 12H19M12 5V19',
  close: 'M6 6L18 18M6 18L18 6',
  check: 'M4 12L9 17L20 6',
  search: 'M17.5 10.5A7 7 0 1 0 3.5 10.5A7 7 0 1 0 17.5 10.5M16 16L21 21',
  eye: 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12A3 3 0 1 0 9 12A3 3 0 1 0 15 12',
  insert: 'M4 4V12Q4 15 7 15H20M15 10L20 15L15 20',
  keys: 'M2 6Q2 5 4 5H20Q22 5 22 7V17Q22 19 20 19H4Q2 19 2 17ZM6 9H6.1M10 9H10.1M14 9H14.1M18 9H18.1M6 12H6.1M10 12H10.1M14 12H14.1M18 12H18.1M8 15H16',
  send: 'M3 4L22 12L3 20L6 12ZM6 12H15',
  review: 'M4 21V4H15L20 9V11M15 4V9H20M8 9H11M8 13H12M10 17A4 4 0 1 0 18 17A4 4 0 1 0 10 17M17 20L20 23',
  trash: 'M3 6H21M9 6V3H15V6M5 6L6 21H18L19 6M10 10V17M14 10V17',
  stack: 'M2 8L12 3L22 8L12 13ZM2 12L12 17L22 12M2 16L12 21L22 16',
  attach: 'M20 11L11 20A5.7 5.7 0 0 1 3 12L12 3A4 4 0 0 1 18 9L9 18A2 2 0 0 1 6 15L14 7',
};

export function icon(name, size = 16) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon i-' + name);
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
