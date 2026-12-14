import { expect, it } from 'bun:test';
import { createTheme, ThemeContext } from '@grafana/data';
import { render, screen } from '@testing-library/react';
import React from 'react';

import { PROVIDERS } from '../config/providers';
import { ANTHROPIC, fitTransform, LIVE_AREA, NEUTRAL, OLLAMA, OPENAI, OPENROUTER } from '../img/providers/glyphs';
import { ProviderIcon } from './ProviderIcon';

const light = createTheme({ colors: { mode: 'light' } });
const dark = createTheme({ colors: { mode: 'dark' } });

it('draws one mark per brand, the same one for both Ollama providers and the neutral one for the rest', () => {
  render(
    <>
      {PROVIDERS.map(({ id, label }) => (
        <ProviderIcon key={id} provider={id} label={label} />
      ))}
      <ProviderIcon provider="vllm-lab" label="A provider of a later version" />
    </>
  );
  const glyph = (name: string) => screen.getByRole('img', { name }).getAttribute('data-glyph');
  expect(glyph('Claude API (Anthropic)')).toBe('anthropic');
  expect(glyph('Ollama (local)')).toBe('ollama');
  expect(glyph('Ollama Cloud')).toBe('ollama');
  expect(glyph('OpenAI API')).toBe('openai');
  expect(glyph('OpenRouter')).toBe('openrouter');
  expect(glyph('Custom OpenAI-compatible')).toBe('neutral');
  expect(glyph('A provider of a later version')).toBe('neutral');
});

it.each([
  ['openai', 'OpenAI API', OPENAI, 'black', 'white'],
  ['openrouter', 'OpenRouter', OPENROUTER, '#03080A', '#FCFCFE'],
])(
  'keeps the fixed colour of the official file of %s, picked by the theme',
  (provider, label, glyph, lightFill, darkFill) => {
    // their brands forbid recolouring, see src/img/providers/NOTICE.md
    const paths = (svg: Element) => Array.from(svg.querySelectorAll('path')).map((path) => path.getAttribute('d'));
    const inTheme = (theme: typeof light) =>
      render(
        <ThemeContext.Provider value={theme}>
          <ProviderIcon provider={provider} label={label} />
        </ThemeContext.Provider>
      );

    const inLight = inTheme(light);
    const lightSvg = screen.getByRole('img', { name: label });
    expect(lightSvg).toHaveAttribute('fill', lightFill);
    expect(lightSvg).not.toHaveAttribute('fill', 'currentColor');
    expect(paths(lightSvg)).toEqual<typeof glyph.paths>(glyph.paths);
    inLight.unmount();

    inTheme(dark);
    const darkSvg = screen.getByRole('img', { name: label });
    expect(darkSvg).toHaveAttribute('fill', darkFill);
    expect(paths(darkSvg)).toEqual<typeof glyph.paths>(glyph.paths);
  }
);

it('is hidden from readers next to the name of the provider and named when it stands alone', () => {
  const { container } = render(<ProviderIcon provider="ollama-local" />);
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  expect(container).toHaveTextContent('');

  render(<ProviderIcon provider="ollama-local" label="Ollama (local)" />);
  expect(screen.getByRole('img', { name: 'Ollama (local)' })).not.toHaveAttribute('aria-hidden');
});

it('has the plugin sizes, 16 px for sm by default and 20 px for md', () => {
  const { container } = render(
    <>
      <ProviderIcon provider="anthropic" />
      <ProviderIcon provider="anthropic" size="md" />
    </>
  );
  const [sm, md] = Array.from(container.querySelectorAll('svg'));
  expect([sm.getAttribute('width'), sm.getAttribute('height')]).toEqual(['16', '16']);
  expect([md.getAttribute('width'), md.getAttribute('height')]).toEqual(['20', '20']);
});

it('holds only paths, filled with the colour of the text unless the brand fixes it, with no title, link or picture', () => {
  const { container } = render(
    <>
      {PROVIDERS.map(({ id }) => (
        <ProviderIcon key={id} provider={id} />
      ))}
    </>
  );
  for (const svg of Array.from(container.querySelectorAll('svg'))) {
    expect(svg).toHaveAttribute('viewBox', '0 0 24 24');
    const fixed = svg.getAttribute('data-glyph') === 'openai' || svg.getAttribute('data-glyph') === 'openrouter';
    expect(svg.getAttribute('fill') === 'currentColor').toBe(!fixed);
    for (const child of Array.from(svg.children)) {
      expect(child.tagName).toBe('path');
      expect(child.getAttributeNames().filter((name) => !['d', 'transform', 'fill-rule'].includes(name))).toEqual([]);
    }
  }
});

it('fits every mark into the same centred square by its longer side', () => {
  for (const { box } of [ANTHROPIC, OLLAMA, OPENAI, OPENROUTER, NEUTRAL]) {
    const [scale, , , , dx, dy] = (/^matrix\((.+)\)$/.exec(fitTransform(box))?.[1] ?? '').split(' ').map(Number);
    const [x, y, width, height] = box;
    const left = x * scale + dx;
    const top = y * scale + dy;
    expect(Math.max(width, height) * scale).toBeCloseTo(LIVE_AREA, 2);
    expect(left + (width * scale) / 2).toBeCloseTo(12, 2);
    expect(top + (height * scale) / 2).toBeCloseTo(12, 2);
  }
});
