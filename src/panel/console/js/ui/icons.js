// Inline SVG icons built with DOM calls (stroke = currentColor). 16×16 grid.
import {s} from '../core/dom.js';
const C='M8 1.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13z';
const SHIELD='M8 1.8l5 1.8v4c0 3-2.2 5-5 6.4C5.2 12.6 3 10.6 3 7.6v-4z';
const P={
 check:'M3 8.5l3 3 7-7',x:'M4 4l8 8M12 4l-8 8',alert:'M8 2l6.5 11.5h-13zM8 6.5v3.2M8 11.6v.1',info:C+'M8 7v4M8 5v.1',help:C+'M6.2 6.4a1.9 1.9 0 113 1.4c-.8.6-1.2.9-1.2 1.8M8 11.7v.1',chat:'M2 3h12v8H7l-4 3V3zM4.5 6h7M4.5 8.5h5',
 play:'M5 3.5v9l7-4.5z',pause:'M5.5 3.5v9M10.5 3.5v9',clock:C+'M8 4.5V8l2.5 1.5',block:C+'M4.5 4.5l7 7',
 'shield-check':SHIELD+'M5.8 8l1.6 1.6 2.9-3','shield-half':SHIELD+'M8 2v12','shield-x':SHIELD+'M6.2 6.2l3.6 3.6M9.8 6.2l-3.6 3.6',
 home:'M2 7.5L8 2.5l6 5M3.5 6.8V13.5h9V6.8',list:'M3 4h10M3 8h10M3 12h10',run:'M1.5 8h3l2-5 3 10 2-5h3',cube:'M8 1.8l5.5 3v6.4L8 14.2l-5.5-3V4.8zM2.5 4.8L8 8l5.5-3.2M8 8v6',
 cpu:'M4.5 4.5h7v7h-7zM6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14',lock:'M4 7h8v6.5H4zM5.8 7V5a2.2 2.2 0 014.4 0v2',
 activity:'M1.5 8h3l2-5 3 10 2-5h3',folder:'M2 4.5h4l1.5 1.5H14v6.5H2z',gear:'M8 5.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4',
 bell:'M4 11V7.5a4 4 0 118 0V11l1 1.5H3zM6.5 14h3',search:'M7 11.5a4.5 4.5 0 100-9 4.5 4.5 0 000 9zM10.5 10.5l3.5 3.5',plus:'M8 3v10M3 8h10',chevron:'M6 3.5l4.5 4.5L6 12.5',menu:'M2.5 4.5h11M2.5 8h11M2.5 11.5h11',
 sun:'M8 5.5a2.5 2.5 0 100 5 2.5 2.5 0 000-5zM8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',moon:'M12.5 9.5A5 5 0 016.5 3.5a5.5 5.5 0 106 6z',
 sidebar:'M2.5 3h11v10h-11zM6.5 3v10',external:'M9 3h4v4M13 3L7.5 8.5M11 9v4H3V5h4',copy:'M5.5 5.5h7v8h-7zM3.5 10.5v-8h7',refresh:'M13 8a5 5 0 11-1.6-3.7M13 2.5v3h-3',
 dag:'M2 3h4v3H2zM10 2h4v3h-4zM10 9h4v3h-4zM2 10h4v3H2zM6 4.5h4M6 11.5h2.5M8.5 11.5V10.5',table:'M2 3h12v10H2zM2 6.5h12M6 3v10',more:'M3.5 8v.1M8 8v.1M12.5 8v.1',attach:'M13 7.5l-5 5a3 3 0 01-4.2-4.2l5.5-5.5a2 2 0 012.8 2.8L6.6 11a1 1 0 01-1.4-1.4L10 4.8',
};
export function icon(name,{size=16,cls=''}={}){
  const svg=s('svg',{viewBox:'0 0 16 16',width:size,height:size,fill:'none',stroke:'currentColor','stroke-width':1.5,'stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false',class:cls||null},s('path',{d:P[name]||P.help}));
  return svg;
}
export const ICON_NAMES=Object.keys(P);
