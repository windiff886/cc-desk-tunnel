// Never let user text terminate a bracketed paste or act as a terminal key.
export const pasteText = (text: string) =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
