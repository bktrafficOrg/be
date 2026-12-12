-- Executed within rollbackRelational's transaction. That procedure rebuilds
-- legacy documents from current typed rows before performing the table swap.
LOCK TABLE users, refresh_sessions, agents, nodes, topology_locks, quota_orders,
  audit_logs, agent_commands, node_submissions, node_observations, fl_servers,
  fl_round_history, fl_config_audit_logs, client, agent_nodes, node_h3_cells,
  agent_node_aliases, agent_connections, fl_server_agent_access, agent_local_training IN ACCESS EXCLUSIVE MODE;
