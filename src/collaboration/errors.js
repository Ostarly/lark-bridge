export class CollabError extends Error {
  constructor(message, code = 'collab_error') {
    super(message);
    this.name = 'CollabError';
    this.code = code;
  }
}
