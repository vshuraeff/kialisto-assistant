import { css } from '@emotion/css';
import type { MarkedToken, Token, Tokens } from 'marked';
import React, { Fragment, memo, type ReactNode, useMemo } from 'react';
import { type GrafanaTheme2 } from '@grafana/data';
import { useStyles2 } from '@grafana/ui';

import { safeLink } from '../chat/links';
import { markedTokens, parseMarkdown } from '../chat/markdown';
import { AddressLink } from './AddressLink';
import { CodeBlock } from './CodeBlock';

interface Props {
  text: string;
  /** Holds back a last line whose meaning is still open. */
  streaming?: boolean;
}

/**
 * Formats text of a model or a tool. Every token becomes a React element, and no HTML string reaches the page: HTML in
 * the text shows as text, an image shows as its description and address, and links go through AddressLink.
 */
export const Markdown = memo(function Markdown({ text, streaming = false }: Props) {
  const styles = useStyles2(getStyles);
  const tokens = useMemo(() => parseMarkdown(text, streaming), [text, streaming]);
  return <div className={styles.markdown}>{tokens ? render(tokens, 0) : <p className={styles.plain}>{text}</p>}</div>;
});

/** Deeper text shows as it was written. */
const MAX_DEPTH = 20;

function render(tokens: Token[], depth: number): ReactNode {
  return markedTokens(tokens).map((token, index) => (
    <Fragment key={index}>{depth > MAX_DEPTH ? token.raw : renderToken(token, depth + 1)}</Fragment>
  ));
}

function renderToken(token: MarkedToken, depth: number): ReactNode {
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'paragraph':
      return <p>{render(token.tokens, depth)}</p>;
    case 'heading':
      // one level for all: a model starts at any level, and the outline of the page must not have gaps
      return <h3>{render(token.tokens, depth)}</h3>;
    case 'code':
      return <CodeBlock code={token.text} language={token.lang} />;
    case 'blockquote':
      return <blockquote>{render(token.tokens, depth)}</blockquote>;
    case 'list': {
      const items = token.items.map((item, index) => <li key={index}>{render(item.tokens, depth)}</li>);
      return token.ordered ? <ol start={Number(token.start)}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'checkbox':
      return token.checked ? '[x] ' : '[ ] ';
    case 'table':
      return <MarkdownTable table={token} depth={depth} />;
    case 'hr':
      return <hr />;
    case 'br':
      return <br />;
    case 'strong':
      return <strong>{render(token.tokens, depth)}</strong>;
    case 'em':
      return <em>{render(token.tokens, depth)}</em>;
    case 'del':
      return <del>{render(token.tokens, depth)}</del>;
    case 'codespan':
      return <code>{token.text}</code>;
    case 'link':
      if (token.autolink && !safeLink(token.href)) {
        // the lexer makes a mail link of every mail address
        return token.text;
      }
      return (
        <AddressLink address={token.autolink ? token.href : decodeEntities(token.href)} text={token.text}>
          {render(token.tokens, depth)}
        </AddressLink>
      );
    case 'image':
      return `[image: ${token.text} (${token.href})]`;
    case 'text':
      return token.tokens ? render(token.tokens, depth) : decodeEntities(token.text);
    case 'escape':
      return token.text;
    default:
      return token.raw;
  }
}

/** A cell with more characters than this gives its column a least width. */
const LONG_CELL = 60;

function MarkdownTable({ table, depth }: { table: Tokens.Table; depth: number }) {
  const styles = useStyles2(getStyles);
  // beside a column that cannot wrap, a long text would get the width of its longest word and make a very high row
  const isLong = table.header.map((_, column) => table.rows.some((row) => row[column].text.length > LONG_CELL));
  const cell = (Cell: 'th' | 'td', { tokens, align }: Tokens.TableCell, index: number) => (
    <Cell key={index} className={isLong[index] ? styles.longCell : undefined} style={{ textAlign: align ?? undefined }}>
      {render(tokens, depth)}
    </Cell>
  );
  return (
    // focusable, so the keyboard can scroll a wide table
    <div className={styles.tableScroll} role="group" aria-label="Table" tabIndex={0}>
      <table>
        <thead>
          <tr>{table.header.map((header, index) => cell('th', header, index))}</tr>
        </thead>
        <tbody>
          {table.rows.map((row, index) => (
            <tr key={index}>{row.map((data, column) => cell('td', data, column))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

/** The lexer decodes numeric references and leaves the named ones to an HTML renderer, which does not exist here. */
function decodeEntities(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => ENTITIES[name]);
}

const getStyles = (theme: GrafanaTheme2) => ({
  markdown: css({
    display: 'flex',
    flexDirection: 'column',
    gap: theme.spacing(1),
    overflowWrap: 'anywhere',
    'p, ul, ol, blockquote, h3': { margin: 0 },
    'li > * + *': { marginTop: theme.spacing(0.5) },
    'ul, ol': { paddingLeft: theme.spacing(2.5) },
    h3: { fontSize: 'inherit', fontWeight: theme.typography.fontWeightBold },
    blockquote: {
      paddingLeft: theme.spacing(1),
      borderLeft: `2px solid ${theme.colors.border.medium}`,
      color: theme.colors.text.secondary,
      '&, p': { fontSize: 'inherit' },
    },
    hr: { margin: theme.spacing(1, 0), borderColor: theme.colors.border.weak },
    // without the & the rule is about this element itself, and no code is a child of it
    '& :not(pre) > code': {
      padding: theme.spacing(0, 0.5),
      border: 0,
      borderRadius: theme.shape.radius.sm,
      background: theme.colors.background.secondary,
      color: 'inherit',
      fontSize: theme.typography.sm.fontSize,
      whiteSpace: 'pre-wrap',
    },
  }),
  plain: css({ whiteSpace: 'pre-wrap' }),
  longCell: css({ minWidth: '23ch' }),
  tableScroll: css({
    overflowX: 'auto',
    overflowWrap: 'normal',
    border: `1px solid ${theme.colors.border.weak}`,
    borderRadius: theme.shape.radius.default,
    table: { width: '100%', fontSize: theme.typography.sm.fontSize },
    'th, td': {
      padding: theme.spacing(0.5, 1),
      borderBottom: `1px solid ${theme.colors.border.weak}`,
      textAlign: 'left',
      verticalAlign: 'top',
    },
    th: { background: theme.colors.background.secondary, fontWeight: theme.typography.fontWeightMedium },
    'tr:last-child td': { borderBottom: 0 },
  }),
});
