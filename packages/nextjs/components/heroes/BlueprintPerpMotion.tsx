/**
 * Perpetual Motion Engine — Blueprint hero illustration
 * Stripped of background/grid/panels. Uses currentColor for all strokes
 * so the parent wrapper can set color per light/dark mode.
 */
const BlueprintPerpMotion = () => (
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="100 80 1000 660" className="kh11-perp">
    <defs>
      <filter id="pm-glow" x="-10%" y="-10%" width="120%" height="120%">
        <feGaussianBlur stdDeviation="2" result="blur" />
        <feMerge>
          <feMergeNode in="blur" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
      <filter id="pm-glowStrong" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="6" result="blur" />
        <feMerge>
          <feMergeNode in="blur" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
      <style>{`
        .pm-flow { stroke-dasharray: 12 28; animation: pm-dash 2s linear infinite; }
        .pm-flow-rev { stroke-dasharray: 12 28; animation: pm-dash-rev 2s linear infinite; }
        .pm-outer { animation: pm-rot 60s linear infinite; }
        .pm-inner { animation: pm-rot-rev 45s linear infinite; }
        .pm-mid { animation: pm-rot 90s linear infinite; }
        .pm-pulse { animation: pm-p 3s ease-in-out infinite; }
        .pm-pulse-2 { animation: pm-p 3s ease-in-out infinite; animation-delay: 1s; }
        .pm-pulse-3 { animation: pm-p 3s ease-in-out infinite; animation-delay: 2s; }
        .pm-orbit-1 { animation: pm-orb 8s linear infinite; }
        .pm-orbit-2 { animation: pm-orb 12s linear infinite; animation-direction: reverse; }
        .pm-orbit-3 { animation: pm-orb 6s linear infinite; }
        @keyframes pm-dash { to { stroke-dashoffset: -40; } }
        @keyframes pm-dash-rev { to { stroke-dashoffset: 40; } }
        @keyframes pm-rot { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        @keyframes pm-rot-rev { from { transform: rotate(360deg); } to { transform: rotate(0deg); } }
        @keyframes pm-p { 0%,100% { opacity: 0.4; } 50% { opacity: 1; } }
        @keyframes pm-orb { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      `}</style>
    </defs>

    {/* Outer orbital ring */}
    <g className="pm-outer" style={{ transformOrigin: "600px 400px" }} filter="url(#pm-glow)">
      <circle
        cx="600"
        cy="400"
        r="280"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeDasharray="5 10"
        opacity="0.3"
      />
      <circle cx="600" cy="120" r="6" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.7" />
      <circle cx="600" cy="680" r="6" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.7" />
      <circle cx="320" cy="400" r="6" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.7" />
      <circle cx="880" cy="400" r="6" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.7" />
    </g>

    {/* Secondary orbital */}
    <g className="pm-mid" style={{ transformOrigin: "600px 400px" }}>
      <circle
        cx="600"
        cy="400"
        r="240"
        fill="none"
        stroke="currentColor"
        strokeWidth="0.8"
        strokeDasharray="3 14"
        opacity="0.25"
      />
      <circle cx="600" cy="160" r="4" fill="currentColor" opacity="0.5" />
      <circle cx="770" cy="293" r="4" fill="currentColor" opacity="0.5" />
      <circle cx="770" cy="507" r="4" fill="currentColor" opacity="0.5" />
      <circle cx="600" cy="640" r="4" fill="currentColor" opacity="0.5" />
      <circle cx="430" cy="507" r="4" fill="currentColor" opacity="0.5" />
      <circle cx="430" cy="293" r="4" fill="currentColor" opacity="0.5" />
    </g>

    {/* Main gear outer ring */}
    <circle cx="600" cy="400" r="200" fill="none" stroke="currentColor" strokeWidth="1.8" opacity="0.45" />
    <circle cx="600" cy="400" r="196" fill="none" stroke="currentColor" strokeWidth="0.6" opacity="0.3" />

    {/* Gear teeth */}
    <g stroke="currentColor" strokeWidth="1.5" fill="none" opacity="0.45">
      <line x1="589" y1="200" x2="589" y2="182" />
      <line x1="611" y1="200" x2="611" y2="182" />
      <line x1="589" y1="182" x2="611" y2="182" />
      <line x1="696" y1="228" x2="705" y2="212" />
      <line x1="715" y1="241" x2="724" y2="225" />
      <line x1="705" y1="212" x2="724" y2="225" />
      <line x1="800" y1="389" x2="818" y2="389" />
      <line x1="800" y1="411" x2="818" y2="411" />
      <line x1="818" y1="389" x2="818" y2="411" />
      <line x1="715" y1="559" x2="724" y2="575" />
      <line x1="696" y1="572" x2="705" y2="588" />
      <line x1="724" y1="575" x2="705" y2="588" />
      <line x1="589" y1="600" x2="589" y2="618" />
      <line x1="611" y1="600" x2="611" y2="618" />
      <line x1="589" y1="618" x2="611" y2="618" />
      <line x1="485" y1="572" x2="476" y2="588" />
      <line x1="504" y1="559" x2="495" y2="575" />
      <line x1="476" y1="588" x2="495" y2="575" />
      <line x1="400" y1="389" x2="382" y2="389" />
      <line x1="400" y1="411" x2="382" y2="411" />
      <line x1="382" y1="389" x2="382" y2="411" />
      <line x1="504" y1="241" x2="495" y2="225" />
      <line x1="485" y1="228" x2="476" y2="212" />
      <line x1="495" y1="225" x2="476" y2="212" />
    </g>

    {/* Inner mechanism ring */}
    <g className="pm-inner" style={{ transformOrigin: "600px 400px" }}>
      <circle cx="600" cy="400" r="140" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.45" />
      <line x1="600" y1="260" x2="600" y2="300" stroke="currentColor" strokeWidth="1" opacity="0.45" />
      <line x1="600" y1="500" x2="600" y2="540" stroke="currentColor" strokeWidth="1" opacity="0.45" />
      <line x1="460" y1="400" x2="500" y2="400" stroke="currentColor" strokeWidth="1" opacity="0.45" />
      <line x1="700" y1="400" x2="740" y2="400" stroke="currentColor" strokeWidth="1" opacity="0.45" />
      <line x1="501" y1="301" x2="530" y2="330" stroke="currentColor" strokeWidth="0.8" opacity="0.35" />
      <line x1="699" y1="301" x2="670" y2="330" stroke="currentColor" strokeWidth="0.8" opacity="0.35" />
      <line x1="501" y1="499" x2="530" y2="470" stroke="currentColor" strokeWidth="0.8" opacity="0.35" />
      <line x1="699" y1="499" x2="670" y2="470" stroke="currentColor" strokeWidth="0.8" opacity="0.35" />
      <circle cx="600" cy="260" r="5" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      <circle cx="600" cy="540" r="5" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      <circle cx="460" cy="400" r="5" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      <circle cx="740" cy="400" r="5" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.55" />
    </g>

    {/* Center hub */}
    <circle
      cx="600"
      cy="400"
      r="80"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      opacity="0.6"
      filter="url(#pm-glow)"
    />
    <circle cx="600" cy="400" r="76" fill="none" stroke="currentColor" strokeWidth="0.7" opacity="0.35" />
    <circle cx="600" cy="400" r="50" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.55" />
    <circle cx="600" cy="400" r="30" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.65" />
    <circle cx="600" cy="400" r="10" fill="currentColor" opacity="0.15" filter="url(#pm-glowStrong)" />
    <circle cx="600" cy="400" r="4" fill="currentColor" opacity="0.8" />

    {/* Hexagonal core */}
    <polygon
      points="600,370 626,385 626,415 600,430 574,415 574,385"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
      opacity="0.7"
    />
    <polygon
      points="600,380 616,389 616,411 600,420 584,411 584,389"
      fill="none"
      stroke="currentColor"
      strokeWidth="0.7"
      opacity="0.5"
    />

    {/* Energy flow paths */}
    <path
      d="M 120,100 L 250,180 Q 350,240 450,320 L 520,370"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      className="pm-flow"
      opacity="0.7"
    />
    <path
      d="M 1080,100 L 950,180 Q 850,240 750,320 L 680,370"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      className="pm-flow"
      opacity="0.7"
    />
    <path
      d="M 520,430 L 450,480 Q 350,560 250,620 L 120,700"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      className="pm-flow-rev"
      opacity="0.7"
    />
    <path
      d="M 680,430 L 750,480 Q 850,560 950,620 L 1080,700"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      className="pm-flow-rev"
      opacity="0.7"
    />

    {/* Recirculation */}
    <path
      d="M 120,700 Q 60,400 120,100"
      fill="none"
      stroke="currentColor"
      strokeWidth="0.8"
      className="pm-flow"
      opacity="0.5"
    />
    <path
      d="M 1080,700 Q 1140,400 1080,100"
      fill="none"
      stroke="currentColor"
      strokeWidth="0.8"
      className="pm-flow"
      opacity="0.5"
    />

    {/* Left sub-mechanism */}
    <g>
      <rect
        x="155"
        y="340"
        width="90"
        height="120"
        rx="3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        opacity="0.4"
      />
      <g stroke="currentColor" strokeWidth="0.8" opacity="0.5">
        <line x1="175" y1="370" x2="225" y2="370" />
        <line x1="175" y1="385" x2="225" y2="385" />
        <line x1="175" y1="400" x2="225" y2="400" />
        <line x1="175" y1="415" x2="225" y2="415" />
        <line x1="175" y1="430" x2="225" y2="430" />
      </g>
      <line
        x1="245"
        y1="400"
        x2="385"
        y2="400"
        stroke="currentColor"
        strokeWidth="1"
        strokeDasharray="6 4"
        opacity="0.35"
      />
      <circle cx="200" cy="358" r="7" fill="none" stroke="currentColor" strokeWidth="0.8" className="pm-pulse" />
      <circle cx="200" cy="442" r="7" fill="none" stroke="currentColor" strokeWidth="0.8" className="pm-pulse-2" />
    </g>

    {/* Right sub-mechanism */}
    <g>
      <rect
        x="955"
        y="340"
        width="90"
        height="120"
        rx="3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        opacity="0.4"
      />
      <g stroke="currentColor" strokeWidth="0.8" opacity="0.5">
        <path d="M 978,368 Q 990,362 1002,368 Q 1014,374 1026,368" fill="none" />
        <path d="M 978,385 Q 990,379 1002,385 Q 1014,391 1026,385" fill="none" />
        <path d="M 978,402 Q 990,396 1002,402 Q 1014,408 1026,402" fill="none" />
        <path d="M 978,419 Q 990,413 1002,419 Q 1014,425 1026,419" fill="none" />
        <path d="M 978,436 Q 990,430 1002,436 Q 1014,442 1026,436" fill="none" />
      </g>
      <line
        x1="955"
        y1="400"
        x2="815"
        y2="400"
        stroke="currentColor"
        strokeWidth="1"
        strokeDasharray="6 4"
        opacity="0.35"
      />
      <circle cx="1000" cy="355" r="7" fill="none" stroke="currentColor" strokeWidth="0.8" className="pm-pulse-3" />
      <circle cx="1000" cy="445" r="7" fill="none" stroke="currentColor" strokeWidth="0.8" className="pm-pulse" />
    </g>

    {/* Top sub-mechanism */}
    <g>
      <circle cx="600" cy="140" r="45" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.4" />
      <circle cx="600" cy="140" r="25" fill="none" stroke="currentColor" strokeWidth="0.8" opacity="0.5" />
      <circle cx="600" cy="140" r="12" fill="none" stroke="currentColor" strokeWidth="0.7" opacity="0.6" />
      <circle cx="600" cy="140" r="4" fill="currentColor" opacity="0.6" className="pm-pulse-2" />
      <line x1="600" y1="185" x2="600" y2="200" stroke="currentColor" strokeWidth="1" opacity="0.4" />
      <line x1="573" y1="140" x2="553" y2="140" stroke="currentColor" strokeWidth="0.6" opacity="0.45" />
      <line x1="627" y1="140" x2="647" y2="140" stroke="currentColor" strokeWidth="0.6" opacity="0.45" />
      <line x1="600" y1="113" x2="600" y2="93" stroke="currentColor" strokeWidth="0.6" opacity="0.45" />
    </g>

    {/* Bottom sub-mechanism */}
    <g>
      <rect
        x="555"
        y="645"
        width="90"
        height="50"
        rx="25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.2"
        opacity="0.4"
      />
      <line x1="575" y1="665" x2="625" y2="665" stroke="currentColor" strokeWidth="0.7" opacity="0.4" />
      <line x1="572" y1="672" x2="628" y2="672" stroke="currentColor" strokeWidth="0.7" opacity="0.55" />
      <line x1="572" y1="679" x2="628" y2="679" stroke="currentColor" strokeWidth="0.7" opacity="0.7" />
      <line x1="600" y1="645" x2="600" y2="615" stroke="currentColor" strokeWidth="1" opacity="0.4" />
    </g>

    {/* Particle orbits */}
    <g className="pm-orbit-1" style={{ transformOrigin: "600px 400px" }}>
      <circle cx="720" cy="280" r="3.5" fill="currentColor" opacity="0.8" filter="url(#pm-glow)" />
    </g>
    <g className="pm-orbit-2" style={{ transformOrigin: "600px 400px" }}>
      <circle cx="480" cy="520" r="3" fill="currentColor" opacity="0.6" filter="url(#pm-glow)" />
    </g>
    <g className="pm-orbit-3" style={{ transformOrigin: "600px 400px" }}>
      <circle cx="500" cy="280" r="3" fill="currentColor" opacity="0.7" filter="url(#pm-glow)" />
    </g>

    {/* Annotations */}
    <g opacity="0.5">
      <line x1="650" y1="140" x2="780" y2="90" stroke="currentColor" strokeWidth="0.8" />
      <circle cx="780" cy="90" r="3" fill="currentColor" />
      <line x1="780" y1="90" x2="880" y2="90" stroke="currentColor" strokeWidth="0.8" />
      <text
        x="785"
        y="84"
        fill="currentColor"
        fontSize="11"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1.5"
        opacity="0.8"
      >
        YIELD CONDENSER
      </text>
      <text
        x="785"
        y="100"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        opacity="0.6"
      >
        ΔP = ∞ | η = 1.00
      </text>
    </g>

    <g opacity="0.5">
      <line x1="740" y1="260" x2="830" y2="210" stroke="currentColor" strokeWidth="0.8" />
      <circle cx="830" cy="210" r="3" fill="currentColor" />
      <line x1="830" y1="210" x2="960" y2="210" stroke="currentColor" strokeWidth="0.8" />
      <text
        x="835"
        y="204"
        fill="currentColor"
        fontSize="11"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1.5"
        opacity="0.8"
      >
        SWAP ENGINE CORE
      </text>
      <text
        x="835"
        y="220"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        opacity="0.6"
      >
        ∅ 400 | FIXED↔FLOAT
      </text>
    </g>

    <g opacity="0.5">
      <line x1="1045" y1="370" x2="1100" y2="300" stroke="currentColor" strokeWidth="0.8" />
      <circle cx="1100" cy="300" r="3" fill="currentColor" />
      <line x1="1100" y1="300" x2="1100" y2="268" stroke="currentColor" strokeWidth="0.8" />
      <text
        x="1030"
        y="262"
        fill="currentColor"
        fontSize="11"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1.5"
        opacity="0.8"
      >
        RATE ACCUMULATOR
      </text>
      <text
        x="1030"
        y="278"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        opacity="0.6"
      >
        IR = f(t) | APY → ∞
      </text>
    </g>

    {/* Center infinity */}
    <text
      x="600"
      y="396"
      textAnchor="middle"
      fill="currentColor"
      fontSize="20"
      fontFamily="'Azeret Mono', monospace"
      filter="url(#pm-glowStrong)"
      opacity="0.9"
    >
      ∞
    </text>

    {/* Flow direction labels */}
    <g opacity="0.35">
      <text
        x="250"
        y="165"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        transform="rotate(-35 250 165)"
      >
        FIXED RATE IN →
      </text>
      <text
        x="910"
        y="175"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        transform="rotate(35 910 175)"
      >
        ← FLOAT RATE IN
      </text>
      <text
        x="240"
        y="640"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        transform="rotate(35 240 640)"
      >
        ← YIELD OUT
      </text>
      <text
        x="920"
        y="630"
        fill="currentColor"
        fontSize="10"
        fontFamily="'Azeret Mono', monospace"
        letterSpacing="1"
        transform="rotate(-35 920 630)"
      >
        YIELD OUT →
      </text>
    </g>

    {/* Dimension line */}
    <g opacity="0.35">
      <line x1="400" y1="640" x2="800" y2="640" stroke="currentColor" strokeWidth="0.6" />
      <line x1="400" y1="634" x2="400" y2="646" stroke="currentColor" strokeWidth="0.6" />
      <line x1="800" y1="634" x2="800" y2="646" stroke="currentColor" strokeWidth="0.6" />
      <text x="585" y="638" fill="currentColor" fontSize="10" fontFamily="'Azeret Mono', monospace" letterSpacing="1">
        ∅ = 400
      </text>
    </g>
  </svg>
);

export default BlueprintPerpMotion;
