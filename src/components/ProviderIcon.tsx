import { css, cx } from '@emotion/css';
import { useTheme2 } from '@grafana/ui';
import React from 'react';

import { isProviderId } from '../config/providers';
import type { ProviderId } from '../contracts';
import { ANTHROPIC, fitTransform, NEUTRAL, OLLAMA, OPENAI, OPENROUTER, type Glyph } from '../img/providers/glyphs';

// OpenAI and OpenRouter forbid recolouring their marks, so they keep the fixed colours of their official files, one per
// theme. The other marks take the colour of the text. See src/img/providers/NOTICE.md.
const GLYPHS: Record<ProviderId, Glyph> = {
  anthropic: ANTHROPIC,
  openai: OPENAI,
  openrouter: OPENROUTER,
  'ollama-cloud': OLLAMA,
  'ollama-local': OLLAMA,
  custom: NEUTRAL,
};

/** The sizes of the plugin's own icons, 16 and 20 px, for a line of text and a heading. @grafana/ui Icon uses 14 and 16 px for sm and md. */
const SIZES: Record<'sm' | 'md', number> = { sm: 16, md: 20 };

const base = css({ flex: 'none' });

interface Props {
  /** The id of the provider. An id that this version does not know gets the neutral glyph. */
  provider: string;
  size?: 'sm' | 'md';
  /** The name of the provider, only where the icon stands without it. Without a label the icon is hidden from readers. */
  label?: string;
  className?: string;
}

/** The mark of a provider, in the colour of the text around it, or in the fixed colour of its brand for the theme. */
export function ProviderIcon({ provider, size = 'sm', label, className }: Props) {
  const { isDark } = useTheme2();
  const glyph = isProviderId(provider) ? GLYPHS[provider] : NEUTRAL;
  const pixels = SIZES[size];
  const transform = fitTransform(glyph.box);
  const fill = glyph.fills ? glyph.fills[isDark ? 'dark' : 'light'] : 'currentColor';
  return (
    <svg
      width={pixels}
      height={pixels}
      viewBox="0 0 24 24"
      fill={fill}
      focusable="false"
      className={cx(base, className)}
      data-glyph={glyph.name}
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })}
    >
      {glyph.paths.map((d) => (
        <path key={d} d={d} transform={transform} fillRule={glyph.fillRule} />
      ))}
    </svg>
  );
}
