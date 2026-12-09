import { Router } from 'express';
import Joi from 'joi';
import { config } from '../config/env.js';
import { AppError, BadRequest, Forbidden } from '../utils/AppError.js';
import { createCollectionClient, CollectionApiError } from '../services/novrpulse/collectionClient.js';

const router = Router();
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!config.novrpulse.collection.entitySources) return res.sendStatus(404);
  return next(req.user?.role === 'ADMIN' ? undefined : Forbidden('Administrator access required.'));
});

const uuid = Joi.string().uuid().required();
const sourceCode = Joi.string().pattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).max(200).required();
const secret = Joi.string().pattern(/^[\x21-\x7e]{1,4096}$/);
const credentialFields = {
  name: Joi.string().trim().min(1).max(200),
  enabled: Joi.boolean(),
  authType: Joi.string().valid('api_key_header', 'bearer'),
  headerName: Joi.string().max(100),
  secret,
};
const credentialCreate = Joi.object({
  ...credentialFields,
  name: credentialFields.name.required(), authType: credentialFields.authType.required(), secret: secret.required(),
  allowedOrigin: Joi.string().uri({ scheme: ['https'] }).max(2000).required(),
}).unknown(false);
const credentialPatch = Joi.object(credentialFields).min(1).unknown(false);
const queryScalar = Joi.alternatives().try(Joi.string().max(2000).allow(''), Joi.number(), Joi.boolean());
const request = Joi.object({
  method: Joi.string().valid('GET'),
  query: Joi.object().pattern(Joi.string().min(1).max(100),
    Joi.alternatives().try(queryScalar, Joi.array().items(queryScalar).min(1).max(20))).max(50),
}).unknown(false);
const sourceFields = {
  name: Joi.string().trim().min(1).max(300), endpointUrl: Joi.string().uri({ scheme: ['https', 'http'] }).max(4000).allow(null),
  adapterKey: Joi.string().valid('rss-v1', 'wordpress-v1', 'json-api-v1', 'html-v1', 'event-jsonld-v1', 'unsupported'),
  enabled: Joi.boolean(), config: Joi.object().unknown(true), metadata: Joi.object().unknown(true),
  credentialId: Joi.string().uuid().allow(null), request,
};
const sourceCreate = Joi.object({ ...sourceFields, sourceCode,
  name: sourceFields.name.required(), endpointUrl: sourceFields.endpointUrl.required(), adapterKey: sourceFields.adapterKey.required(),
}).unknown(false);
const sourcePatch = Joi.object(sourceFields).min(1).unknown(false);

// Validation errors never echo a submitted provider secret. Collector errors keep
// their actionable code/status but omit upstream text and details at this boundary.
function endpoint(operation, schema, idSchema) {
  return async (req, res, next) => {
    try {
      if (idSchema && idSchema.validate(req.params.id).error) throw BadRequest('Invalid collector identifier.');
      const { value, error } = schema ? schema.validate(req.body, { convert: false }) : { value: undefined };
      if (error) throw BadRequest('Invalid collector settings. Check the required fields.');
      const result = await operation(createCollectionClient(), value, req.params.id);
      res.status(req.method === 'POST' ? 201 : 200).json(result);
    } catch (error) {
      if (error instanceof CollectionApiError)
        return next(new AppError(error.status || 502, 'Collector request failed. Check the error code and refresh before retrying.', undefined, error.code));
      return next(error instanceof AppError ? error : new AppError(502, 'Collector service unavailable.'));
    }
  };
}
router.get('/provider-credentials', endpoint(async (api) => ({ credentials: await api.listProviderCredentials() })));
router.post('/provider-credentials', endpoint((api, value) => api.createProviderCredential(value), credentialCreate));
router.get('/provider-credentials/:id', endpoint((api, _value, id) => api.getProviderCredential(id), null, uuid));
router.patch('/provider-credentials/:id', endpoint((api, value, id) => api.updateProviderCredential(id, value), credentialPatch, uuid));
router.get('/sources', endpoint(async (api) => ({ sources: await api.listSources() })));
router.post('/sources', endpoint((api, value) => api.createSource(value), sourceCreate));
router.get('/sources/:id', endpoint((api, _value, id) => api.getSource(id), null, sourceCode));
router.patch('/sources/:id', endpoint((api, value, id) => api.updateSource(id, value), sourcePatch, sourceCode));
router.delete('/sources/:id', endpoint((api, _value, id) => api.deleteSource(id), null, sourceCode));
router.get('/adapters', endpoint((api) => api.getAdapters()));
router.get('/licences', endpoint(async (api) => ({ licences: await api.listLicences() })));
export default router;
