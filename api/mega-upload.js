import { createMegaUploadHandler } from '../lib/mega-upload.js';

export const config = {
  api: {
    bodyParser: false
  }
};

export default createMegaUploadHandler();
