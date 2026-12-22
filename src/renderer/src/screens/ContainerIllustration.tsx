/** An isometric stack of shipping containers on the local Docker host. */
export function ContainerIllustration() {
  return (
    <svg className="docker-art" viewBox="18 -8 324 232" aria-hidden="true" focusable="false">
      <defs>
        <g id="docker-cargo" strokeLinejoin="round">
          <path className="cargo-roof" d="M0 0 116 -58 166 -33 50 25Z" />
          <path className="cargo-end" d="M0 0 50 25V62L0 37Z" />
          <path className="cargo-side" d="M50 25 166 -33V4L50 62Z" />
          <g className="cargo-detail" fill="none">
            <path d="M5 6 23 15V43L5 34ZM27 17 45 26V54L27 45Z" />
            <path d="M12 9V37M34 20V48M10 24l5 2.5M32 35l5 2.5" />
            <path d="m4 37 46 23 112-56M53 26l110-55" />
            {Array.from({ length: 11 }, (_, i) => (
              <path key={i} d="M0 0v25l3-1.5v-25" transform={`translate(${58 + i * 10} ${27 - i * 5})`} />
            ))}
            <path d="m14 0 102-51m-92 56 102-51m-92 56 102-51m-92 56 102-51" />
          </g>
        </g>
      </defs>
      <g className="docker-base" strokeLinejoin="round">
        <path d="m45 145 152-76 126 63-152 76Z" />
        <path d="m45 145 126 63 152-76v7l-152 76-126-63Z" />
      </g>
      <use href="#docker-cargo" x="70" y="108" className="cargo-lower" />
      <use href="#docker-cargo" x="123" y="135" className="cargo-lower" />
      <use href="#docker-cargo" x="70" y="69" />
    </svg>
  );
}
