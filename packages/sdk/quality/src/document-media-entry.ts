/** Browser-safe document media path/format rules, mention parser, and byte-signature checks. */
export {
  DOCUMENT_ASSETS_DIR,
  DOCUMENT_MEDIA_EXTENSIONS,
  type DocumentMediaDescriptor,
  type DocumentMediaExtension,
  type DocumentMediaKind,
  type DocumentMediaMention,
  type DocumentMediaQuery,
  DocumentMediaQuerySchema,
  type DocumentMediaRef,
  type DocumentMediaRefusal,
  type DocumentMediaState,
  documentAssetsDirOf,
  documentDocsRoot,
  documentMediaMentions,
  documentMediaOf,
  documentMediaRoots,
  documentMediaState,
  documentRelativePath,
  documentSlugOf,
  type ResolveDocumentMediaOptions,
  resolveDocumentMedia,
} from './document-media/contract.ts';
export {
  mediaBytesMatch,
  type SniffedMediaExtension,
  sniffMediaBytes,
} from './media-signature.ts';
