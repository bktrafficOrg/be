// Documents store timestamps as Extended JSON dates. ISO timestamps sort
// chronologically, with the primary key breaking ties.
export const reconcilePublicAgentQuota = `
  WITH excess AS (
    SELECT id FROM agents
    WHERE document->'ownerId' = to_jsonb($1::text)
      AND document->>'status' IS DISTINCT FROM 'REVOKED'
    ORDER BY document #>> '{createdAt,$date}' ASC NULLS FIRST, id ASC
    OFFSET $2
  ), restricted AS (
    UPDATE agents a
    SET document = a.document || '{"flMode":"PRIVATE","flTrainingAllowed":false}'
      || CASE WHEN a.document->>'flMode' IS DISTINCT FROM 'PRIVATE'
              THEN '{"privateByPlanQuota":true}'::jsonb ELSE '{}'::jsonb END
    FROM excess
    WHERE a.id = excess.id
    RETURNING a.id
  ), revoked AS (
    SELECT array_agg(id) AS ids FROM restricted
  )
  UPDATE fl_servers s
  SET document = s.document
    || CASE WHEN jsonb_typeof(s.document->'grantedAgentIds') = 'array'
         THEN jsonb_build_object('grantedAgentIds', (s.document->'grantedAgentIds') - revoked.ids)
         ELSE '{}'::jsonb END
    || CASE WHEN jsonb_typeof(s.document->'whitelistedAgentIds') = 'array'
         THEN jsonb_build_object('whitelistedAgentIds', (s.document->'whitelistedAgentIds') - revoked.ids)
         ELSE '{}'::jsonb END
  FROM revoked
  WHERE s.document->'grantedAgentIds' ?| revoked.ids
     OR s.document->'whitelistedAgentIds' ?| revoked.ids
`;
