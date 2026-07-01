import { useState, useEffect } from "react";
import type { User, Session } from "@supabase/supabase-js";
import { supabase } from "./supabase";

export interface Profile {
  id: string;
  email: string | null;
  role: "user" | "admin";
  created_at: string;
}

export function useAuth() {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        fetchProfile(session.user.id);
      } else {
        setLoading(false);
      }
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        fetchProfile(session.user.id);
      } else {
        setProfile(null);
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  async function fetchProfile(userId: string) {
    try {
      const { data } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", userId)
        .single();
      setProfile(data as Profile | null);
    } catch {
      setProfile(null);
    } finally {
      setLoading(false);
    }
  }

  const isAdmin = profile?.role === "admin";

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error: error?.message ?? null };
  };

  const signUp = async (email: string, password: string, adminCode?: string) => {
    const { data, error } = await supabase.auth.signUp({ email, password });
    if (error) return { error: error.message, message: undefined as string | undefined };

    if (data.user) {
      const ADMIN_CODE = import.meta.env.VITE_ADMIN_CODE as string | undefined;
      const role =
        ADMIN_CODE && adminCode && adminCode === ADMIN_CODE ? "admin" : "user";
      await supabase.from("profiles").upsert({
        id: data.user.id,
        email,
        role,
      });
    }

    return {
      error: null as string | null,
      message: "Account created! You can now log in.",
    };
  };

  const signOut = async () => {
    await supabase.auth.signOut();
  };

  const promoteToAdmin = async (userId: string) => {
    const { error } = await supabase
      .from("profiles")
      .update({ role: "admin" })
      .eq("id", userId);
    return { error: error?.message ?? null };
  };

  const demoteFromAdmin = async (userId: string) => {
    if (userId === user?.id) return { error: "Cannot demote yourself" };
    const { error } = await supabase
      .from("profiles")
      .update({ role: "user" })
      .eq("id", userId);
    return { error: error?.message ?? null };
  };

  return {
    user,
    session,
    profile,
    loading,
    isAdmin,
    signIn,
    signUp,
    signOut,
    promoteToAdmin,
    demoteFromAdmin,
  };
}
