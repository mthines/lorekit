export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  public: {
    Tables: {
      api_tokens: {
        Row: {
          created_at: string
          id: string
          last_used_at: string | null
          name: string
          org_access: string
          org_ids: string[]
          permissions: string[]
          scopes: string[]
          token_hash: string
          token_prefix: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          last_used_at?: string | null
          name: string
          org_access?: string
          org_ids?: string[]
          permissions?: string[]
          scopes?: string[]
          token_hash: string
          token_prefix: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          last_used_at?: string | null
          name?: string
          org_access?: string
          org_ids?: string[]
          permissions?: string[]
          scopes?: string[]
          token_hash?: string
          token_prefix?: string
          user_id?: string
        }
        Relationships: []
      }
      blog_post_likes: {
        Row: {
          likes: number
          slug: string
          updated_at: string
        }
        Insert: {
          likes?: number
          slug: string
          updated_at?: string
        }
        Update: {
          likes?: number
          slug?: string
          updated_at?: string
        }
        Relationships: []
      }
      audit_log: {
        Row: {
          action: string
          created_at: string
          id: string
          metadata: Json | null
          resource_id: string | null
          resource_type: string | null
          target: string | null
          user_id: string | null
        }
        Insert: {
          action: string
          created_at?: string
          id?: string
          metadata?: Json | null
          resource_id?: string | null
          resource_type?: string | null
          target?: string | null
          user_id?: string | null
        }
        Update: {
          action?: string
          created_at?: string
          id?: string
          metadata?: Json | null
          resource_id?: string | null
          resource_type?: string | null
          target?: string | null
          user_id?: string | null
        }
        Relationships: []
      }
      github_installations: {
        Row: {
          account_type: string
          created_at: string
          github_account_id: number
          github_account_login: string
          id: string
          installation_id: number
          status: string
          updated_at: string
          user_id: string | null
        }
        Insert: {
          account_type: string
          created_at?: string
          github_account_id: number
          github_account_login: string
          id?: string
          installation_id: number
          status?: string
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          account_type?: string
          created_at?: string
          github_account_id?: number
          github_account_login?: string
          id?: string
          installation_id?: number
          status?: string
          updated_at?: string
          user_id?: string | null
        }
        Relationships: []
      }
      installation_repositories: {
        Row: {
          active: boolean
          added_at: string
          full_name: string
          id: string
          installation_id: number
          removed_at: string | null
        }
        Insert: {
          active?: boolean
          added_at?: string
          full_name: string
          id?: string
          installation_id: number
          removed_at?: string | null
        }
        Update: {
          active?: boolean
          added_at?: string
          full_name?: string
          id?: string
          installation_id?: number
          removed_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "installation_repositories_installation_id_fkey"
            columns: ["installation_id"]
            isOneToOne: false
            referencedRelation: "github_installations"
            referencedColumns: ["installation_id"]
          },
        ]
      }
      memories: {
        Row: {
          archived_at: string | null
          attributes: Json
          content_type: string
          created_at: string
          created_by: string | null
          expires_at: string | null
          fts: unknown
          id: string
          key: string
          org_id: string | null
          origin_branch: string | null
          origin_commit: string | null
          origin_pr: number | null
          origin_repo: string | null
          scope: string
          source_agent: string | null
          supersedes: string | null
          tags: string[]
          trigger: string | null
          updated_at: string
          updated_by: string | null
          user_id: string | null
          value: string
          version: number
        }
        Insert: {
          archived_at?: string | null
          attributes?: Json
          content_type?: string
          created_at?: string
          created_by?: string | null
          expires_at?: string | null
          fts?: unknown
          id?: string
          key: string
          org_id?: string | null
          origin_branch?: string | null
          origin_commit?: string | null
          origin_pr?: number | null
          origin_repo?: string | null
          scope: string
          source_agent?: string | null
          supersedes?: string | null
          tags?: string[]
          trigger?: string | null
          updated_at?: string
          updated_by?: string | null
          user_id?: string | null
          value: string
          version?: number
        }
        Update: {
          archived_at?: string | null
          attributes?: Json
          content_type?: string
          created_at?: string
          created_by?: string | null
          expires_at?: string | null
          fts?: unknown
          id?: string
          key?: string
          org_id?: string | null
          origin_branch?: string | null
          origin_commit?: string | null
          origin_pr?: number | null
          origin_repo?: string | null
          scope?: string
          source_agent?: string | null
          supersedes?: string | null
          tags?: string[]
          trigger?: string | null
          updated_at?: string
          updated_by?: string | null
          user_id?: string | null
          value?: string
          version?: number
        }
        Relationships: [
          {
            foreignKeyName: "memories_org_id_fkey"
            columns: ["org_id"]
            isOneToOne: false
            referencedRelation: "orgs"
            referencedColumns: ["id"]
          },
        ]
      }
      memory_citations: {
        Row: {
          cited_memory_id: string
          citing_memory_id: string | null
          correlation_id: string | null
          created_at: string
          id: string
          user_id: string
        }
        Insert: {
          cited_memory_id: string
          citing_memory_id?: string | null
          correlation_id?: string | null
          created_at?: string
          id?: string
          user_id: string
        }
        Update: {
          cited_memory_id?: string
          citing_memory_id?: string | null
          correlation_id?: string | null
          created_at?: string
          id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "memory_citations_cited_memory_id_fkey"
            columns: ["cited_memory_id"]
            isOneToOne: false
            referencedRelation: "memories"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "memory_citations_citing_memory_id_fkey"
            columns: ["citing_memory_id"]
            isOneToOne: false
            referencedRelation: "memories"
            referencedColumns: ["id"]
          },
        ]
      }
      memory_personal_keys: {
        Row: {
          created_at: string
          key: string
          scope: string
          user_id: string
        }
        Insert: {
          created_at?: string
          key: string
          scope: string
          user_id: string
        }
        Update: {
          created_at?: string
          key?: string
          scope?: string
          user_id?: string
        }
        Relationships: []
      }
      memory_read_daily: {
        Row: {
          count: number
          day: string
          memory_id: string
          read_kind: string
        }
        Insert: {
          count?: number
          day: string
          memory_id: string
          read_kind: string
        }
        Update: {
          count?: number
          day?: string
          memory_id?: string
          read_kind?: string
        }
        Relationships: [
          {
            foreignKeyName: "memory_read_daily_memory_id_fkey"
            columns: ["memory_id"]
            isOneToOne: false
            referencedRelation: "memories"
            referencedColumns: ["id"]
          },
        ]
      }
      org_invites: {
        Row: {
          created_at: string
          expires_at: string | null
          id: string
          invited_by: string | null
          invitee_email: string | null
          invitee_handle: string | null
          org_id: string
          responded_at: string | null
          role: string
          status: string
        }
        Insert: {
          created_at?: string
          expires_at?: string | null
          id?: string
          invited_by?: string | null
          invitee_email?: string | null
          invitee_handle?: string | null
          org_id: string
          responded_at?: string | null
          role?: string
          status?: string
        }
        Update: {
          created_at?: string
          expires_at?: string | null
          id?: string
          invited_by?: string | null
          invitee_email?: string | null
          invitee_handle?: string | null
          org_id?: string
          responded_at?: string | null
          role?: string
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "org_invites_org_id_fkey"
            columns: ["org_id"]
            isOneToOne: false
            referencedRelation: "orgs"
            referencedColumns: ["id"]
          },
        ]
      }
      org_limits: {
        Row: {
          created_at: string
          max_memories: number | null
          org_id: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          max_memories?: number | null
          org_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          max_memories?: number | null
          org_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "org_limits_org_id_fkey"
            columns: ["org_id"]
            isOneToOne: true
            referencedRelation: "orgs"
            referencedColumns: ["id"]
          },
        ]
      }
      org_members: {
        Row: {
          created_at: string
          org_id: string
          role: string
          user_id: string
        }
        Insert: {
          created_at?: string
          org_id: string
          role?: string
          user_id: string
        }
        Update: {
          created_at?: string
          org_id?: string
          role?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "org_members_org_id_fkey"
            columns: ["org_id"]
            isOneToOne: false
            referencedRelation: "orgs"
            referencedColumns: ["id"]
          },
        ]
      }
      org_scope_bindings: {
        Row: {
          created_at: string
          created_by: string | null
          id: string
          org_id: string
          personal_prefixes: string[]
          scope: string
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          id?: string
          org_id: string
          personal_prefixes?: string[]
          scope: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          id?: string
          org_id?: string
          personal_prefixes?: string[]
          scope?: string
        }
        Relationships: [
          {
            foreignKeyName: "org_scope_bindings_org_id_fkey"
            columns: ["org_id"]
            isOneToOne: false
            referencedRelation: "orgs"
            referencedColumns: ["id"]
          },
        ]
      }
      orgs: {
        Row: {
          created_at: string
          created_by: string | null
          deleted_at: string | null
          id: string
          name: string
          slug: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          deleted_at?: string | null
          id?: string
          name: string
          slug: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          deleted_at?: string | null
          id?: string
          name?: string
          slug?: string
          updated_at?: string
        }
        Relationships: []
      }
      plans: {
        Row: {
          created_at: string
          description: string | null
          max_memories: number
          name: string
          requests_per_minute: number
          token_requests_per_day: number
          token_requests_per_minute: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          max_memories: number
          name: string
          requests_per_minute: number
          token_requests_per_day?: number
          token_requests_per_minute?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          max_memories?: number
          name?: string
          requests_per_minute?: number
          token_requests_per_day?: number
          token_requests_per_minute?: number
          updated_at?: string
        }
        Relationships: []
      }
      rate_limit_counters: {
        Row: {
          count: number
          user_id: string
          window_seconds: number
          window_start: string
        }
        Insert: {
          count?: number
          user_id: string
          window_seconds?: number
          window_start: string
        }
        Update: {
          count?: number
          user_id?: string
          window_seconds?: number
          window_start?: string
        }
        Relationships: []
      }
      usage_events: {
        Row: {
          auth_type: string
          created_at: string
          duration_ms: number | null
          id: string
          memory_count: number | null
          org_id: string | null
          outcome: string
          plan_name: string | null
          scope_type: string | null
          tool_name: string
          user_id: string | null
        }
        Insert: {
          auth_type: string
          created_at?: string
          duration_ms?: number | null
          id?: string
          memory_count?: number | null
          org_id?: string | null
          outcome: string
          plan_name?: string | null
          scope_type?: string | null
          tool_name: string
          user_id?: string | null
        }
        Update: {
          auth_type?: string
          created_at?: string
          duration_ms?: number | null
          id?: string
          memory_count?: number | null
          org_id?: string | null
          outcome?: string
          plan_name?: string | null
          scope_type?: string | null
          tool_name?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "usage_events_org_id_fkey"
            columns: ["org_id"]
            isOneToOne: false
            referencedRelation: "orgs"
            referencedColumns: ["id"]
          },
        ]
      }
      usage_events_hourly: {
        Row: {
          bucket: string
          client: string | null
          correlation_id: string | null
          duration_ms: number
          event_count: number
          first_seen: string
          host: string | null
          kind: string | null
          last_seen: string
          memory_count_max: number | null
          outcome: string
          result_count: number
          scope: string | null
          scope_type: string | null
          session_kind: string | null
          tool_name: string
          user_id: string | null
        }
        Insert: {
          bucket: string
          client?: string | null
          correlation_id?: string | null
          duration_ms?: number
          event_count: number
          first_seen: string
          host?: string | null
          kind?: string | null
          last_seen: string
          memory_count_max?: number | null
          outcome: string
          result_count?: number
          scope?: string | null
          scope_type?: string | null
          session_kind?: string | null
          tool_name: string
          user_id?: string | null
        }
        Update: {
          bucket?: string
          client?: string | null
          correlation_id?: string | null
          duration_ms?: number
          event_count?: number
          first_seen?: string
          host?: string | null
          kind?: string | null
          last_seen?: string
          memory_count_max?: number | null
          outcome?: string
          result_count?: number
          scope?: string | null
          scope_type?: string | null
          session_kind?: string | null
          tool_name?: string
          user_id?: string | null
        }
        Relationships: []
      }
      usage_rollup_state: {
        Row: {
          id: boolean
          purged_through: string
          rolled_through: string
        }
        Insert: {
          id?: boolean
          purged_through?: string
          rolled_through?: string
        }
        Update: {
          id?: boolean
          purged_through?: string
          rolled_through?: string
        }
        Relationships: []
      }
      user_limits: {
        Row: {
          created_at: string
          max_memories: number | null
          plan_name: string | null
          requests_per_minute: number | null
          token_requests_per_day: number | null
          token_requests_per_minute: number | null
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          max_memories?: number | null
          plan_name?: string | null
          requests_per_minute?: number | null
          token_requests_per_day?: number | null
          token_requests_per_minute?: number | null
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          max_memories?: number | null
          plan_name?: string | null
          requests_per_minute?: number | null
          token_requests_per_day?: number | null
          token_requests_per_minute?: number | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "user_limits_plan_name_fkey"
            columns: ["plan_name"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["name"]
          },
        ]
      }
      user_plans: {
        Row: {
          created_at: string
          plan_name: string
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          plan_name?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          plan_name?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "user_plans_plan_name_fkey"
            columns: ["plan_name"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["name"]
          },
        ]
      }
      webhook_secrets: {
        Row: {
          active: boolean
          created_at: string
          id: string
          repo: string | null
          secret: string
          user_id: string
        }
        Insert: {
          active?: boolean
          created_at?: string
          id?: string
          repo?: string | null
          secret: string
          user_id: string
        }
        Update: {
          active?: boolean
          created_at?: string
          id?: string
          repo?: string | null
          secret?: string
          user_id?: string
        }
        Relationships: []
      }
      retention_policies: {
        Row: {
          created_at: string
          enabled: boolean
          id: string
          max_read_count: number | null
          max_seen_count: number | null
          min_age_days: number | null
          mode: string
          name: string
          scope: string
          unseen_days: number | null
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          enabled?: boolean
          id?: string
          max_read_count?: number | null
          max_seen_count?: number | null
          min_age_days?: number | null
          mode?: string
          name: string
          scope: string
          unseen_days?: number | null
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          enabled?: boolean
          id?: string
          max_read_count?: number | null
          max_seen_count?: number | null
          min_age_days?: number | null
          mode?: string
          name?: string
          scope?: string
          unseen_days?: number | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      groom_sweep_stats: {
        Row: {
          archived_total: number
          id: boolean
          last_run_at: string | null
          policies_evaluated: number
          runs_total: number
          started_at: string
        }
        Insert: {
          archived_total?: number
          id?: boolean
          last_run_at?: string | null
          policies_evaluated?: number
          runs_total?: number
          started_at?: string
        }
        Update: {
          archived_total?: number
          id?: boolean
          last_run_at?: string | null
          policies_evaluated?: number
          runs_total?: number
          started_at?: string
        }
        Relationships: []
      }
      github_relevance_configs: {
        Row: {
          active: boolean
          agent_name: string
          bucket_tag: string
          created_at: string
          id: string
          installation_id: number
          key_prefix: string
          marker_close: string
          marker_open: string
          record_host: string | null
          record_kind: string
          ttl_days: number
          updated_at: string
        }
        Insert: {
          active?: boolean
          agent_name: string
          bucket_tag: string
          created_at?: string
          id?: string
          installation_id: number
          key_prefix: string
          marker_close: string
          marker_open: string
          record_host?: string | null
          record_kind?: string
          ttl_days?: number
          updated_at?: string
        }
        Update: {
          active?: boolean
          agent_name?: string
          bucket_tag?: string
          created_at?: string
          id?: string
          installation_id?: number
          key_prefix?: string
          marker_close?: string
          marker_open?: string
          record_host?: string | null
          record_kind?: string
          ttl_days?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "github_relevance_configs_installation_id_fkey"
            columns: ["installation_id"]
            isOneToOne: false
            referencedRelation: "github_installations"
            referencedColumns: ["installation_id"]
          },
        ]
      }
    }
    Views: {
      usage_events_all: {
        Row: {
          at: string | null
          client: string | null
          correlation_id: string | null
          duration_ms: number | null
          event_count: number | null
          first_seen: string | null
          host: string | null
          kind: string | null
          last_seen: string | null
          memory_count_max: number | null
          outcome: string | null
          result_count: number | null
          scope: string | null
          scope_type: string | null
          session_kind: string | null
          tool_name: string | null
          user_id: string | null
        }
        Relationships: []
      }
    }
    Functions: {
      archive_memory: {
        Args: { p_key: string; p_scope: string; p_user_id: string }
        Returns: string
      }
      lorekit_check_rate_limit: {
        Args: { p_user_id: string; p_window_seconds?: number }
        Returns: {
          allowed: boolean
          current_count: number
          limit_value: number
          retry_after_seconds: number
        }[]
      }
      lorekit_check_token_rate_limit: {
        Args: { p_token_id: string; p_user_id: string }
        Returns: {
          allowed: boolean
          breached_window: string
          current_count: number
          limit_value: number
          retry_after_seconds: number
        }[]
      }
      lorekit_default_limit: { Args: { p_key: string }; Returns: number }
      lorekit_find_user_by_github_id: {
        Args: { p_github_account_id: string }
        Returns: string
      }
      lorekit_get_limit: {
        Args: { p_key: string; p_user_id: string }
        Returns: number
      }
      lorekit_get_org_limit: {
        Args: { p_key: string; p_org_id: string }
        Returns: number
      }
      lorekit_installation_remove: {
        Args: { p_installation_id: number }
        Returns: undefined
      }
      lorekit_installation_remove_repos: {
        Args: { p_installation_id: number; p_repos: string[] }
        Returns: undefined
      }
      lorekit_installation_upsert: {
        Args: {
          p_account_type: string
          p_github_account_id: number
          p_github_account_login: string
          p_installation_id: number
          p_repos: string[]
          p_status: string
          p_user_id: string
        }
        Returns: string
      }
      lorekit_invite_addressed_to_caller: {
        Args: { p_invite: Database["public"]["Tables"]["org_invites"]["Row"] }
        Returns: boolean
      }
      lorekit_invite_org_details: {
        Args: { p_invite_id: string }
        Returns: {
          inviter_avatar_url: string
          inviter_handle: string
          member_count: number
          org_created_at: string
          org_name: string
          org_slug: string
        }[]
      }
      lorekit_api_token_org_allowed: {
        Args: { p_org_access: string; p_org_id: string; p_org_ids: string[] }
        Returns: boolean
      }
      lorekit_api_token_scope_allowed: {
        Args: { p_patterns: string[]; p_scope: string }
        Returns: boolean
      }
      lorekit_api_token_scopes_valid: { Args: { p_patterns: string[] }; Returns: boolean }
      lorekit_api_token_set_scoping: {
        Args: {
          p_org_access: string
          p_org_ids: string[]
          p_scopes: string[]
          p_token_id: string
        }
        Returns: {
          id: string
          org_access: string
          org_ids: string[]
          scopes: string[]
        }[]
      }
      lorekit_member_org_ids: { Args: { p_user_id: string }; Returns: string[] }
      lorekit_memory_count: { Args: { p_user_id: string }; Returns: Json }
      lorekit_memory_activity: {
        Args: {
          p_bucket?: string
          p_host?: string[]
          p_host_mode?: string
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_kind?: string[]
          p_kind_mode?: string
          p_origin_branch?: string[]
          p_origin_branch_mode?: string
          p_origin_pr?: string[]
          p_origin_pr_mode?: string
          p_origin_repo?: string[]
          p_origin_repo_mode?: string
          p_owner?: string[]
          p_owner_mode?: string
          p_scope?: string
          p_since?: string
          p_source_agent?: string[]
          p_source_agent_mode?: string
          p_tags?: string[]
          p_tags_mode?: string
          p_trigger?: string[]
          p_trigger_mode?: string
          p_until?: string
          p_user_id: string
        }
        Returns: {
          bucket: string
          count: number
          scope: string
        }[]
      }
      lorekit_memory_facet_catalog: {
        Args: {
          p_archived?: boolean
          p_created_since?: string
          p_created_until?: string
          p_exclude_tags?: string[]
          p_host?: string[]
          p_host_mode?: string
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_kind?: string[]
          p_kind_mode?: string
          p_max_opened_count?: number
          p_max_read_count?: number
          p_max_seen_count?: number
          p_min_age_days?: number
          p_min_opened_count?: number
          p_min_read_count?: number
          p_min_seen_count?: number
          p_opened_within_days?: number
          p_origin_branch?: string[]
          p_origin_branch_mode?: string
          p_origin_pr?: string[]
          p_origin_pr_mode?: string
          p_origin_repo?: string[]
          p_origin_repo_mode?: string
          p_owner?: string[]
          p_owner_mode?: string
          p_scope?: string
          p_source_agent?: string[]
          p_source_agent_mode?: string
          p_tags?: string[]
          p_tags_mode?: string
          p_trigger?: string[]
          p_trigger_mode?: string
          p_unseen_days?: number
          p_user_id: string
        }
        Returns: Json
      }
      lorekit_memory_facets: {
        Args: {
          p_archived?: boolean
          p_host?: string[]
          p_host_mode?: string
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_kind?: string[]
          p_kind_mode?: string
          p_origin_branch?: string[]
          p_origin_branch_mode?: string
          p_origin_pr?: string[]
          p_origin_pr_mode?: string
          p_origin_repo?: string[]
          p_origin_repo_mode?: string
          p_owner?: string[]
          p_owner_mode?: string
          p_scope?: string
          p_source_agent?: string[]
          p_source_agent_mode?: string
          p_tags?: string[]
          p_tags_mode?: string
          p_trigger?: string[]
          p_trigger_mode?: string
          p_user_id: string
        }
        Returns: {
          count: number
          facet: string
          value: string
        }[]
      }
      lorekit_memory_pivot_grid: {
        Args: {
          p_archived?: boolean
          p_col_facet: string
          p_created_since?: string
          p_created_until?: string
          p_exclude_tags?: string[]
          p_host?: string[]
          p_host_mode?: string
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_kind?: string[]
          p_kind_mode?: string
          p_limit?: number
          p_max_opened_count?: number
          p_max_read_count?: number
          p_max_seen_count?: number
          p_min_age_days?: number
          p_min_opened_count?: number
          p_min_read_count?: number
          p_min_seen_count?: number
          p_opened_within_days?: number
          p_origin_branch?: string[]
          p_origin_branch_mode?: string
          p_origin_pr?: string[]
          p_origin_pr_mode?: string
          p_origin_repo?: string[]
          p_origin_repo_mode?: string
          p_owner?: string[]
          p_owner_mode?: string
          p_row_facet: string
          p_scope?: string
          p_source_agent?: string[]
          p_source_agent_mode?: string
          p_tags?: string[]
          p_tags_mode?: string
          p_trigger?: string[]
          p_trigger_mode?: string
          p_unseen_days?: number
          p_user_id?: string
        }
        Returns: Json
      }
      lorekit_memory_read_ranking: {
        Args: {
          p_direction?: string
          p_key_scopes?: string[]
          p_limit?: number
          p_scope?: string
          p_user_id: string
        }
        Returns: {
          created_at: string
          id: string
          key: string
          last_read_at: string | null
          read_count: number
          scope: string
          seen_count: number | null
        }[]
      }
      lorekit_memory_scopes: {
        Args: {
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_user_id: string
        }
        Returns: {
          count: number
          last_activity: string | null
          scope: string
        }[]
      }
      lorekit_memory_tag_catalog: {
        Args: {
          p_archived?: boolean
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_user_id: string
        }
        Returns: Json
      }
      lorekit_memory_tags: {
        Args: {
          p_archived?: boolean
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_user_id: string
        }
        Returns: {
          count: number
          tag: string
        }[]
      }
      lorekit_org_can: {
        Args: { p_capability: string; p_org_id: string; p_user_id: string }
        Returns: boolean
      }
      lorekit_org_actor: {
        Args: { p_actor_user_id: string }
        Returns: string
      }
      lorekit_org_create: {
        Args: { p_actor_user_id?: string; p_name: string; p_slug: string }
        Returns: string
      }
      lorekit_org_delete: {
        Args: { p_actor_user_id?: string; p_org_id: string }
        Returns: undefined
      }
      lorekit_org_invite: {
        Args: {
          p_actor_user_id?: string
          p_invitee_email?: string
          p_invitee_handle?: string
          p_org_id: string
          p_role?: string
        }
        Returns: string
      }
      lorekit_org_invite_accept: {
        Args: { p_invite_id: string }
        Returns: undefined
      }
      lorekit_org_invite_decline: {
        Args: { p_invite_id: string }
        Returns: undefined
      }
      lorekit_org_invite_revoke: {
        Args: { p_actor_user_id?: string; p_invite_id: string }
        Returns: undefined
      }
      lorekit_org_leave: { Args: { p_org_id: string }; Returns: undefined }
      lorekit_org_member_remove: {
        Args: {
          p_actor_user_id?: string
          p_org_id: string
          p_target_user_id: string
        }
        Returns: undefined
      }
      lorekit_org_member_role: {
        Args: {
          p_actor_user_id?: string
          p_org_id: string
          p_role: string
          p_target_user_id: string
        }
        Returns: undefined
      }
      lorekit_org_members_list: {
        Args: { p_actor_user_id?: string; p_org_id: string }
        Returns: {
          avatar_url: string
          handle: string
          joined_at: string
          role: string
          user_id: string
        }[]
      }
      lorekit_org_purge: { Args: { p_org_id: string }; Returns: undefined }
      lorekit_org_rename: {
        Args: { p_actor_user_id?: string; p_name: string; p_org_id: string }
        Returns: undefined
      }
      lorekit_org_role: {
        Args: { p_org_id: string; p_user_id: string }
        Returns: string
      }
      lorekit_purge_all_expired_memories: { Args: never; Returns: number }
      lorekit_purge_old_usage_events: {
        Args: { p_older_than?: string }
        Returns: number
      }
      lorekit_purge_rate_limit_counters: {
        Args: { p_older_than?: string }
        Returns: number
      }
      lorekit_read_activity: {
        Args: {
          p_bucket?: string
          p_key_scopes?: string[]
          p_scope?: string
          p_since?: string
          p_until?: string
          p_user_id: string
        }
        Returns: {
          bucket: string
          count: number
          scope: string | null
        }[]
      }
      lorekit_record_memory_reads: {
        Args: {
          p_memory_ids: string[]
          p_read_kind: string
        }
        Returns: undefined
      }
      lorekit_record_usage_event: {
        Args: {
          p_auth_type?: string
          p_client?: string
          p_correlation_id?: string
          p_duration_ms?: number
          p_host?: string
          p_kind?: string
          p_memory_count?: number
          p_org_id?: string
          p_outcome?: string
          p_plan_name?: string
          p_result_count?: number
          p_scope?: string
          p_scope_type?: string
          p_tool_name?: string
          p_user_id?: string
        }
        Returns: string
      }
      lorekit_relevance_config_deactivate: {
        Args: { p_bucket_tag: string; p_installation_id: number }
        Returns: undefined
      }
      lorekit_relevance_config_for_repo: {
        Args: { p_repo: string }
        Returns: {
          agent_name: string
          bucket_tag: string
          installation_id: number
          key_prefix: string
          marker_close: string
          marker_open: string
          record_host: string
          record_kind: string
          ttl_days: number
          user_id: string
        }[]
      }
      lorekit_relevance_config_set: {
        Args: {
          p_agent_name: string
          p_bucket_tag: string
          p_installation_id: number
          p_key_prefix: string
          p_marker_close: string
          p_marker_open: string
          p_record_host?: string
          p_record_kind?: string
          p_ttl_days?: number
        }
        Returns: string
      }
      lorekit_schedule_maintenance: { Args: never; Returns: string }
      lorekit_scope_bind: {
        Args: { p_org_id: string; p_scope: string }
        Returns: string
      }
      lorekit_scope_unbind: {
        Args: { p_org_id: string; p_scope: string }
        Returns: undefined
      }
      lorekit_usage_rollup_run: {
        Args: {
          p_keep?: string
          p_max_hours?: number
          p_rollup_keep?: string
        }
        Returns: Json
      }
      lorekit_usage_rollup_verify: {
        Args: { p_from: string; p_to: string }
        Returns: {
          bucket: string
          client: string | null
          host: string | null
          kind: string | null
          outcome: string
          raw_duration_ms: number
          raw_events: number
          raw_peak: number | null
          raw_records: number
          rollup_duration_ms: number
          rollup_events: number
          rollup_peak: number | null
          rollup_records: number
          scope: string | null
          scope_type: string | null
          tool_name: string
          user_id: string | null
        }[]
      }
      memory_delete: {
        Args: {
          p_force?: boolean
          p_key?: string
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_org_slug?: string
          p_scope?: string
          p_user_id: string
        }
        Returns: {
          archived: boolean
          deleted: boolean
        }[]
      }
      memory_write: {
        Args: {
          p_attributes?: Json
          p_clear_ttl?: boolean
          p_content_type?: string
          p_created_at?: string
          p_expected_version?: number
          p_edit?: boolean
          p_key: string
          p_key_org_access?: string
          p_key_org_ids?: string[]
          p_key_scopes?: string[]
          p_org_slug?: string
          p_personal?: boolean
          p_origin_branch?: string
          p_origin_commit?: string
          p_origin_pr?: number
          p_origin_repo?: string
          p_scope: string
          p_source_agent?: string
          p_supersedes?: string
          p_tags?: string[] | null
          p_trigger?: string
          p_ttl_seconds?: number
          p_user_id: string
          p_value: string
        }
        Returns: {
          archived_at: string | null
          attributes: Json
          binding_org_slug: string
          content_type: string
          created_at: string
          expires_at: string
          host: string | null
          id: string
          inserted: boolean
          key: string
          kind: string | null
          org_routed: boolean
          origin_branch: string | null
          origin_commit: string | null
          origin_pr: number | null
          origin_repo: string | null
          scope: string
          seen_count: number
          source_agent: string | null
          supersedes: string | null
          tags: string[]
          trigger: string | null
          updated_at: string
          value: string
          version: number
        }[]
      }
      purge_archived_memories: {
        Args: { p_retention_days?: number; p_user_id: string }
        Returns: number
      }
      purge_expired_memories: { Args: { p_user_id: string }; Returns: number }
      restore_memory: {
        Args: { p_key: string; p_scope: string; p_user_id: string }
        Returns: string
      }
      show_limit: { Args: never; Returns: number }
      show_trgm: { Args: { "": string }; Returns: string[] }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
