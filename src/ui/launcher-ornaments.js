// Self-contained vector backgrounds for the data-URL window. All geometry is
// local, non-interactive and independent of the two game illustrations.
const ornaments = (() => {
  const svg = (w, h, art, color) => {
    const source = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" fill="${color}" stroke-linecap="round" stroke-linejoin="round">${art}</svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(source)}")`;
  };
  const repeat = (count, draw) => Array.from({length:count}, (_, i) => draw(i)).join('');
  const at = (art, x, y, scale = 1, angle = 0, opacity = 1) =>
    `<g transform="translate(${x} ${y}) rotate(${angle}) scale(${scale})" opacity="${opacity}">${art}</g>`;
  const path = (d, opacity = 1) => `<path d="${d}" opacity="${opacity}"/>`;
  const line = (d, color, width = 1, opacity = 1) =>
    `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" opacity="${opacity}"/>`;
  const disk = (x, y, r, opacity = 1) => `<circle cx="${x}" cy="${y}" r="${r}" opacity="${opacity}"/>`;
  const sparkle = path('M0-10Q1-1 8 0Q1 1 0 10Q-1 1-8 0Q-1-1 0-10');
  const pine = path('M0-12L5-3H3L8 4H5L10 10H1V12H-1V10H-10L-5 4H-8L-3-3H-5Z');
  const starfield = repeat(29, i => disk((i*71)%206+5, (i*i*13 + i*29)%79+6, .5+i%3*.32, .35+i%4*.15));
  const marks = {
    mint: path('M-9 8C-12-6-1-6 10-10C9 3 7 10-6 9L5-5Z'),
    sky: path('M-11 1L11-10L5 10L-1 4L7-6L-4 3Z'),
    violet: path('M0-11L6-4L11 0L5 4L0 11L-5 4L-11 0L-6-4ZM0-5L-4 0L0 5L4 0Z'),
    sakura: repeat(5, i => at(path('M0-1C-7-5-5-13 0-9C5-13 7-5 0-1'),0,0,1,i*72)),
    crimson: path('M-1 11V5L-10 6L-8 3L-12-2L-6-1L-5-5L-2-2L0-12L3-2L6-5L6-1L12-2L8 3L10 6L1 5V11Z'),
    amber: disk(0,0,6) + repeat(8,i => at(path('M-1-8L0-12L1-8Z'),0,0,1,i*45)),
    forest: pine,
    mocha: path('M-12 8L-3-9L2 0L6-5L12 8ZM-7 2L-3 0L0 2L-3-5Z'),
    night: path('M5-10A11 11 0 1 0 10 5A10 10 0 0 1 5-10') + at(sparkle,5,-4,.48),
    graphite: path('M0-12L11-6V6L0 12L-11 6V-6ZM0-9L-8-5L0-1L8-5ZM-9-3V5L-1 9V1ZM9-3L1 1V9L9 5Z'),
    newyear: repeat(6, i => at(path('M-1 0V-6L-4-9L-3-10L0-8L3-10L4-9L1-6V0Z'),0,0,1,i*60)),
    spring: repeat(5, i => at(path('M0-2C-5-4-6-11 0-11C6-11 5-4 0-2'),0,0,1,i*72)) + disk(0,0,1)
  };

  const lantern = `<g fill="#ffcf78">
    <path d="M-5-13h10v27H-5zM-1 13h2l2 12h-6z"/>
    <ellipse rx="14" ry="11" fill="#dc3727"/><ellipse rx="10" ry="11" fill="#fc6434"/>
    <ellipse rx="5" ry="11" fill="#ff9951"/>
    ${line('M-12-6Q0-3 12-6M-12 6Q0 3 12 6','#ffda82',1.2)}
  </g>`;
  function garland(w, h) {
    const cord = line(`M0 0Q${w/2} ${h*2} ${w} 0`,'#efb75d',1.2);
    return cord + repeat(5, i => {
      const t = (i+1)/6, x = t*w, y = 4*h*t*(1-t);
      return line(`M${x} ${y}v12`,'#fbd681') + at(lantern,x,y+14,i%2 ? .83 : .57);
    });
  }
  function lanterns() {
    return svg(290,60,garland(290,24) + at(marks.spring,16,36,.7)
      + at(marks.spring,267,28,.8) + at(sparkle,114,50,.6),gold);
  }
  function lanternMarket() {
    const pavilion = `<path fill="#ba3c27" d="M-24 0H24V26H-24Z"/>
      ${repeat(6,i=>`<path fill="#ffdb86" d="M${i*7-20} 6h5v12h-5z"/>`)}
      <path fill="#163f3c" stroke="#ffc779" stroke-width="1.5" d="M0-20Q18-2 36-6L27 2H-27L-36-6Q-18-2 0-20Z"/>`;
    return svg(214,160,at(starfield,0,20,1,0,.65) + garland(214,33)
      + disk(144,87,24,.91)
      + `<path fill="#235452" d="M0 105Q24 68 63 108T141 111T214 96V160H0Z"/>`
      + at(pavilion,109,92,.63) + at(pavilion,109,111,.94) + at(pavilion,109,134,1.32)
      + at(pavilion,40,132,1.12) + at(pavilion,185,128,1.25)
      + line('M-5 136Q31 106 32 82L64 65M26 99L12 76M181 112L194 81L219 60M193 85L174 68','#52252a',4)
      + [[13,78],[30,92],[45,76],[63,66],[177,70],[196,82],[211,65]].map(([x,y],i)=>
        `<g fill="${i%2?'#ffa697':'#f2554b'}">${at(marks.spring,x,y,.62+i%3*.18,i*33)}</g>`+disk(x,y,1.6)).join('')
      + at(garland(214,13),0,125),gold);
  }

  function landscape(key, color) {
    const mark = marks[key];
    const wind = line('M-8 89Q38 114 102 77T225 52M-8 94Q38 120 102 80T225 59',color,1,.45);
    const hills = path('M0 79Q34 54 90 83T214 71V126H0Z',.17)
      + path('M0 104Q39 116 110 90T214 81V126H0Z',.24);
    const peaks = path('M0 87L27 64L44 76L80 42L115 75L149 52L214 96V126H0Z',.26)
      + path('M0 89L22 76L70 101L144 65L158 77L179 65L214 83V126H0Z',.43);
    const birds = line('M107 35q5-1 8 3q3-6 10-7M133 43q4 0 6 3q2-4 7-5M91 26q3 0 5 2q2-3 5-3',color,1.6);
    const petals = repeat(7, i => at(mark, 22 + i*28, 84 - i*8 + (i%3)*14, .4+i%3*.23, 33*i, .4+i%3*.2));
    switch (key) {
      case 'mint': return wind + petals + line('M-5 114Q52 127 110 90T220 80',color,2,.28)
        + at(mark,54,51,1.62,-14) + at(mark,32,44,-.8,104,.55);
      case 'sky': return path('M0 87Q13 59 35 72C57 34 95 68 96 85Q131 74 139 100Q180 61 214 82V126H0Z',.24)
        + `<path d="M-2 100C92 107 111 32 78 51S98 112 152 46" stroke="${color}" stroke-width="1.4" stroke-dasharray="4 5" fill="none"/>`
        + at(mark,166,32,1.7,6) + at(mark,120,31,.68,-10,.48);
      case 'violet': return starfield + repeat(6, i => at(mark,26+i*32,78-i%3*19,.9+i%3*.65,0,.35+i%3*.26))
        + line('M0 100L58 59L90 40L122 78L154 59L186 40L214 59',color,1,.45) + hills;
      case 'sakura': return petals + path('M0 80Q25 63 44 42L31 18L47 39L70 32L97 12L74 35L50 44L32 65L69 59L27 70L0 91Z',.65)
        + [[24,62,1.5],[48,40,1.2],[68,59,.8],[80,26,1],[34,21,.6],[130,75,.6]].map(([x,y,s])=>at(mark,x,y,s,x)).join('');
      case 'crimson': return wind + at(mark,57,57,2.35,-20) + at(mark,108,39,1.25,25,.64)
        + at(mark,132,76,.81,-27) + at(mark,172,32,.63,48,.56) + hills;
      case 'amber': return at(mark,77,63,3.15,22) + hills + birds
        + repeat(6,i => line(`M${12+i*13} ${88+i*5}h${83-i*9}m6 0h${16+i*4}`,color,1.5,.6));
      case 'forest': return hills + disk(145,46,23,.29) + birds
        + repeat(13,i=>at(pine,i*18,94+i%3*6,1.4+((i*7)%5)*.45,0,.38+i%3*.26));
      case 'mocha': return disk(120,50,25,.35) + peaks + birds
        + path('M0 83Q37 73 98 104T214 87V126H0Z',.6);
      case 'night': return at(mark,79,38,2) + starfield + peaks
        + line('M142 39l44-29M133 37l23-16',color,1.2,.54) + at(sparkle,142,39,.65);
      case 'graphite': return repeat(15,i=>at(mark,17+i%5*41+(i>=5 && i<10 ? 16 : 0),24+Math.floor(i/5)*36,1.08+(i%3)*.24,0,.26+(i%4)*.16));
    }
  }

  // A fixed midnight dial, not a live clock. Reuse the radial ticks and arcs
  // within each SVG so they cost nothing to animate while the tray is hidden.
  const gold = '#ffdb91';
  const ice = '#bdeaff';
  function dial() {
    const ring = (r, width, opacity) => `<circle r="${r}" fill="none" stroke="${gold}" stroke-width="${width}" opacity="${opacity}"/>`;
    return `<circle r="49" fill="#132648" opacity=".88"/>` + ring(51,.7,.46) + ring(48,1.5,1) + ring(39,.6,.62)
      + repeat(60,i => at(i%5 ? path('M-.45-46h.9v2h-.9Z',.7) : path('M0-47L1.5-44L0-40L-1.5-44Z'),0,0,1,i*6))
      + [[0,-28,'XII'],[30,4,'III'],[0,35,'VI'],[-31,4,'IX']].map(([x,y,n]) =>
        `<text x="${x}" y="${y}" text-anchor="middle" font-family="Georgia,serif" font-size="10">${n}</text>`).join('')
      + path('M0-27L1-19L1 6L0 10L-1 6L-1-19Z') + path('M0-21L3-14L1 5H-1L-3-14Z')
      + disk(0,0,3.5) + `<circle r="1.7" fill="#192d50"/>`
      + at(sparkle,0,-48,1.1) + at(sparkle,34,34,.6) + at(sparkle,-34,-34,.6);
  }
  function firework(x,y,size,color) {
    const ray = line('M0-5Q1-20 0-28M0-32v-2',color,1.2)
      + line('M3-10Q6-19 6-24',color,.8,.7) + disk(0,-38,1.15) + disk(7,-27,.7);
    return `<g fill="${color}">` + at(
      `<circle r="40" fill="url(#halo)" opacity=".48"/>` + repeat(16,i=>at(ray,0,0,i%2?.85:1,i*22.5))
      + at(sparkle,0,0,1.1), x,y,size) + '</g>';
  }
  const glow = `<defs><radialGradient id="halo"><stop stop-color="#ffce81" stop-opacity=".7"/><stop offset="1" stop-color="#ffb250" stop-opacity="0"/></radialGradient></defs>`;
  function midnight() {
    const mountains = `<g fill="#74a7d9">${path('M0 118L28 95L54 110L78 86L145 110L176 88L214 115V155H0Z',.44)}</g>`;
    const town = repeat(13,i=>{
      const height = 10+((i*7)%17);
      return at(`<path d="M-7 0V-${height}H7V0" fill="#193354"/>
        <path d="M-10 ${-height}l10-6 10 6Z" fill="#beddf4"/>
        <path d="M-6 ${3-height}h3v3h-3zm5 0h2v3h-2zm4 0h2v3h-2Z" fill="${i%3?gold:ice}"/>`,
      i*17,146+Math.round(5*Math.sin(i)));
    });
    return glow + `<g fill="${ice}">${starfield}</g>` + firework(29,51,.78,ice) + firework(181,30,.83,gold)
      + firework(195,70,.46,'#ffa8b8') + mountains + at(dial(),107,65,.95)
      + at(marks.newyear,32,96,.65,15,.72) + at(marks.newyear,158,83,.55,-8,.8)
      + town + `<g fill="#102645">${path('M0 127Q48 151 118 143T214 123V160H0Z')}`
      + [[1,114,2.6],[16,126,1.7],[27,132,1.3],[186,134,1.4],[201,119,2.3],[214,104,3.1]].map(([x,y,s])=>at(pine,x,y,s)).join('') + '</g>'
      + line('M-4 139Q53 156 102 145T218 136',ice,1.4,.84) + line('M-4 136Q56 165 115 149T218 140',gold,.76,.72);
  }
  function celebration() {
    return svg(392,72,glow + at(starfield,8,0,.87) + at(starfield,195,0,.93)
      + firework(265,42,1.24,gold) + firework(192,24,.72,ice) + firework(325,20,.65,'#ffb7bf')
      + line('M-4 71Q127 28 246 58T410 49M5 75Q146 26 248 53T408 45',gold,.82,.8)
      + at(sparkle,103,49,.8) + at(sparkle,348,57,.68) + at(marks.newyear,132,17,.72,15),gold);
  }
  function ribbon(mark, color) {
    return svg(334,54,
      line('M0 51C138 49 182-22 330 26M74 54C182 28 203-4 328 21',color,.9,.53)
      + line('M148 54Q236-8 319 46',color,1.4,.3)
      + at(mark,118,22,.48,-12,.65) + at(mark,197,35,.79,15) + at(mark,260,20,1.18,-14,.82)
      + at(sparkle,153,12,.54) + at(sparkle,231,44,.5) + at(sparkle,302,33,.7)
      + disk(130,36,2) + disk(281,30,1.6) + disk(174,24,1.8),color);
  }
  function badge(key) {
    return svg(26,26,at(marks[key] || marks.mint,13,13),THEMES[key].accent);
  }
  function apply(key, style) {
    const {accent} = THEMES[key];
    const event = key === 'newyear';
    style.setProperty('--motif',badge(key));
    style.setProperty('--ribbon',ribbon(marks[key] || marks.mint,event ? ice : accent));
    style.setProperty('--scenery',key === 'spring' ? lanternMarket()
      : event ? svg(214,160,midnight(),gold) : svg(214,126,landscape(key,accent) || '',accent));
  }
  return {apply, badge, celebration, lanterns};
})();
