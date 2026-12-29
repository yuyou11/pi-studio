import { defineMessages } from '../define';

export const preview = defineMessages({
  'preview.unsupported': {
    en: 'Preview is not supported for this file type',
    zh: '不支持预览此格式的文件',
  },
  'preview.unsupportedExt': {
    en: 'Preview is not supported for .{ext} files',
    zh: '不支持预览 .{ext} 文件',
  },
  'preview.tooLarge': {
    en: 'Too large to preview (limit {limit})',
    zh: '内容过大（上限 {limit}）',
  },
  'preview.tooLargeRemote': {
    en: 'Too large to display remotely (limit {limit})',
    zh: '内容过大，无法在远程显示（上限 {limit}）',
  },
  'preview.tooManyPixels': {
    en: 'Image has too many pixels (limit {limit} pixels)',
    zh: '图片像素过多（上限 {limit} 像素）',
  },
  'preview.outputTooLarge': {
    en: 'Preview output is too large (limit {limit})',
    zh: '预览结果过大（上限 {limit}）',
  },
  'preview.encrypted': {
    en: 'Password-protected files cannot be previewed',
    zh: '受密码保护的文件无法预览',
  },
  'preview.corrupt': {
    en: 'Unable to read this file. It may be corrupt.',
    zh: '无法读取此文件，文件可能已损坏。',
  },
  'preview.retry': { en: 'Retry', zh: '重试' },
  'preview.loading': { en: 'Loading…', zh: '正在加载…' },
  'preview.loadFailed': { en: 'Unable to load the preview.', zh: '无法加载预览。' },
  'preview.expired': {
    en: 'Preview expired. Reopen the file to continue.',
    zh: '预览已过期，请重新打开文件。',
  },

  'preview.pdfPrev': { en: 'Previous page', zh: '上一页' },
  'preview.pdfNext': { en: 'Next page', zh: '下一页' },
  'preview.pdfPageStatus': { en: '{page} / {total}', zh: '{page} / {total}' },
  'preview.pdfZoomOut': { en: 'Zoom out', zh: '缩小' },
  'preview.pdfZoomIn': { en: 'Zoom in', zh: '放大' },
  'preview.pdfFitWidth': { en: 'Fit width', zh: '适应宽度' },
  'preview.pdfPageAlt': { en: 'Page {page}', zh: '第 {page} 页' },
  'preview.pdfPageLoading': { en: 'Loading page…', zh: '正在加载页面…' },
  'preview.pdfPageFailed': { en: 'Unable to load this page', zh: '无法加载此页面' },
  'preview.pdfTruncated': {
    en: 'Only the first {limit} pages are shown',
    zh: '仅显示前 {limit} 页',
  },

  'preview.docxTruncated': {
    en: 'Only the beginning of this document is shown',
    zh: '文档过长，仅显示前面部分',
  },
  'preview.docxImagesSkipped': {
    en: 'Some embedded images were omitted',
    zh: '部分内嵌图片已省略',
  },

  'preview.sheet': { en: 'Sheet', zh: '工作表' },
  'preview.sheetEmpty': { en: 'This sheet is empty', zh: '此工作表为空' },
  'preview.loadMoreRows': { en: 'Load more rows', zh: '加载更多行' },
  'preview.sheetsTruncated': {
    en: 'Only the first {limit} sheets are shown',
    zh: '仅显示前 {limit} 个工作表',
  },
  'preview.rowsTruncated': {
    en: 'Only the first {limit} rows are shown',
    zh: '仅显示前 {limit} 行',
  },
  'preview.colsTruncated': {
    en: 'Only the first {limit} columns are shown',
    zh: '仅显示前 {limit} 列',
  },
  'preview.cellsTruncated': {
    en: 'Reached the {limit} cell limit',
    zh: '已达 {limit} 个单元格上限',
  },
});
