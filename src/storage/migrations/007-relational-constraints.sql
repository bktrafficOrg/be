-- Current ownership and component records must have parents.
ALTER TABLE refresh_sessions ADD FOREIGN KEY ("userId") REFERENCES users ON DELETE CASCADE;
ALTER TABLE agents ADD FOREIGN KEY ("ownerId") REFERENCES users ON DELETE RESTRICT;
ALTER TABLE agent_commands ADD FOREIGN KEY ("agentId") REFERENCES agents ON DELETE CASCADE;
ALTER TABLE agent_nodes ADD FOREIGN KEY ("agentId") REFERENCES agents ON DELETE CASCADE;
ALTER TABLE agent_nodes ADD FOREIGN KEY ("nodeId") REFERENCES nodes ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE node_h3_cells ADD FOREIGN KEY ("nodeId") REFERENCES nodes ON DELETE CASCADE;
ALTER TABLE agent_node_aliases ADD FOREIGN KEY ("agentId") REFERENCES agents ON DELETE CASCADE;
ALTER TABLE agent_node_aliases ADD FOREIGN KEY ("nodeId") REFERENCES nodes ON DELETE CASCADE;
ALTER TABLE agent_connections ADD FOREIGN KEY ("agentId") REFERENCES agents ON DELETE CASCADE;
ALTER TABLE agent_connections ADD FOREIGN KEY (source) REFERENCES nodes ON DELETE CASCADE;
ALTER TABLE agent_connections ADD FOREIGN KEY (target) REFERENCES nodes ON DELETE CASCADE;
ALTER TABLE fl_server_agent_access ADD FOREIGN KEY ("serverId") REFERENCES fl_servers ON DELETE CASCADE;
ALTER TABLE fl_server_agent_access ADD FOREIGN KEY ("agentId") REFERENCES agents ON DELETE CASCADE;

-- Cursor paging, cleanup, scoped lookups, membership and map votes.
CREATE INDEX v7_sessions_user ON refresh_sessions ("userId");
CREATE INDEX v7_sessions_expiry ON refresh_sessions ("expiresAt");
CREATE INDEX v7_agents_owner_status ON agents ("ownerId",status,id);
CREATE INDEX v7_agents_owner_name ON agents ("ownerId",lower(name));
CREATE INDEX v7_agent_nodes_node ON agent_nodes ("nodeId","agentId");
CREATE INDEX v7_node_h3_cells_lookup ON node_h3_cells (cell,"nodeId");
CREATE INDEX v7_agent_alias_lookup ON agent_node_aliases ("nodeId","agentId",position DESC);
CREATE INDEX v7_agent_connection_source ON agent_connections (source);
CREATE INDEX v7_agent_connection_target ON agent_connections (target);
CREATE INDEX v7_fl_access_agent ON fl_server_agent_access ("agentId");
CREATE INDEX v7_quota_user_history ON quota_orders ("userId","orderCode" DESC);
CREATE INDEX v7_quota_pending_expiry ON quota_orders ("expiresAt","orderCode") WHERE status = 'PENDING_PAYMENT';
CREATE INDEX v7_commands_pending ON agent_commands ("agentId",status,"expiresAt");
CREATE UNIQUE INDEX v7_submissions_identity ON node_submissions ("agentId","nodeId","timestamp","generatedAt") WHERE "speedRatio" >= 0;
CREATE INDEX v7_submissions_forecast ON node_submissions ("nodeId","timestamp","agentId","generatedAt" DESC,id DESC);
CREATE INDEX v7_submissions_expiry ON node_submissions ("createdAt");
CREATE INDEX v7_observations_expiry ON node_observations ("validUntil");
CREATE INDEX v7_fl_round_history ON fl_round_history ("serverId","timestamp" DESC,id DESC);
CREATE INDEX v7_fl_config_audit_history ON fl_config_audit_logs ("serverId","timestamp" DESC,id DESC);
ALTER TABLE agent_local_training ADD FOREIGN KEY ("agentId") REFERENCES agents ON DELETE CASCADE;
