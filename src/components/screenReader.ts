import { css } from '@emotion/css';

export const getScreenReaderOnlyStyle = () =>
  css({ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' });
