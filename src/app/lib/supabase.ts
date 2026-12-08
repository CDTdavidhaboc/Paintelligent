import { createClient } from '@supabase/supabase-js';
import { sendPasswordResetEmail, generatePIN, sendVerificationEmail } from './emailService';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
const supabaseServiceRoleKey = import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Missing Supabase environment variables');
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

export const supabaseAdmin = supabaseServiceRoleKey 
  ? createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    })
  : null;

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const slimmedUserIds = new Set<string>();

const slimAuthMetadataIfNeeded = async (session: any) => {
  const tokenLen = session?.access_token?.length || 0;
  const user = session?.user;
  if (tokenLen <= 8000 || !user?.id || !supabaseAdmin || slimmedUserIds.has(user.id)) {
    return;
  }
  slimmedUserIds.add(user.id);
  try {
    const meta = user.user_metadata || {};
    await supabaseAdmin.auth.admin.updateUserById(user.id, {
      user_metadata: {
        full_name: meta.full_name || user.email,
        role: meta.role || 'Owner',
        email_verified: meta.email_verified ?? true,
      },
    });
    await supabase.auth.refreshSession();
  } catch {
    // Best-effort JWT size cleanup
  }
};

const getPreferredDbClient = async (normalizedEmail?: string) => {
  const { data: sessionData } = await supabase.auth.getSession();
  const session = sessionData?.session;
  const tokenLen = session?.access_token?.length || 0;

  if (tokenLen > 8000 && supabaseAdmin) {
    void slimAuthMetadataIfNeeded(session);
    return { primary: supabaseAdmin, fallback: null as typeof supabaseAdmin };
  }

  const sessionEmail = session?.user?.email?.toLowerCase().trim();
  const hasMatchingSession = normalizedEmail ? sessionEmail === normalizedEmail : Boolean(session);

  if (hasMatchingSession || !supabaseAdmin) {
    return { primary: supabase, fallback: supabaseAdmin };
  }

  return { primary: supabaseAdmin, fallback: null as typeof supabaseAdmin };
};

// ============================================================
// CHECK USER FUNCTIONS
// ============================================================

export const checkAuthUserExists = async (email: string) => {
  console.log('🔍 Checking if user exists in Auth:', email);
  
  try {
    if (!supabaseAdmin) {
      console.log('❌ Admin client not available');
      return { success: false, error: 'Admin client not available', exists: false };
    }

    const { data: userList, error: listError } = await supabaseAdmin.auth.admin.listUsers();
    
    if (listError) {
      console.error('❌ Error listing users:', listError);
      return { success: false, error: listError.message, exists: false };
    }

    const user = userList?.users?.find((u: any) => u.email === email.toLowerCase().trim());
    
    if (user) {
      console.log('✅ User found in Auth:', user.id);
      return { success: true, user, exists: true };
    } else {
      console.log('❌ User NOT found in Auth');
      return { success: true, exists: false };
    }
  } catch (error) {
    console.error('❌ Error checking auth user:', error);
    return { success: false, error: String(error), exists: false };
  }
};

export const checkUserExistsInData = async (email: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const client = supabaseAdmin || supabase;
    const { data, error } = await client
      .from('user_data')
      .select('email')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (error) {
      return { success: false, error: error.message, exists: false };
    }

    return { success: true, exists: !!data, user: data || undefined };
  } catch (error) {
    console.error('❌ Error checking user_data:', error);
    return { success: false, error: String(error), exists: false };
  }
};

// ============================================================
// REGISTER USER - STEP 1: SEND CODE ONLY
// ============================================================

export const registerUser = async (email: string, password: string, fullName: string) => {
  console.log('📝 Pre-registering user:', email);
  
  try {
    const normalizedEmail = email.toLowerCase().trim();
    
    if (!normalizedEmail) {
      return { success: false, error: 'Please enter your email address.' };
    }
    if (!email.includes('@') || !email.includes('.')) {
      return { success: false, error: 'Please enter a valid email address.' };
    }
    if (!password || password.length === 0) {
      return { success: false, error: 'Please enter a password.' };
    }
    if (password.length < 6) {
      return { success: false, error: 'Password must be at least 6 characters.' };
    }
    if (!fullName || fullName.trim().length === 0) {
      return { success: false, error: 'Please enter your full name.' };
    }

    console.log('🔍 Checking if user already exists...');
    
    const authCheck = await checkAuthUserExists(normalizedEmail);
    if (authCheck.exists) {
      return { 
        success: false, 
        error: 'This email is already registered. Please login instead.' 
      };
    }

    const dataCheck = await checkUserExistsInData(normalizedEmail);
    if (dataCheck.exists) {
      return { 
        success: false, 
        error: 'This email is already registered. Please login instead.' 
      };
    }

    const { data: pendingData } = await supabase
      .from('pending_registrations')
      .select('*')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (pendingData) {
      console.log('🗑️ Deleting existing pending registration for:', normalizedEmail);
      await supabase
        .from('pending_registrations')
        .delete()
        .eq('email', normalizedEmail);
    }

    const verificationCode = generatePIN();
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 10);

    console.log('🔑 Generated verification code:', verificationCode);

    const { error: insertError } = await supabase
      .from('pending_registrations')
      .insert({
        email: normalizedEmail,
        full_name: fullName.trim(),
        password_hash: password,
        verification_code: verificationCode,
        verification_code_expires_at: expiresAt.toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

    if (insertError) {
      console.error('❌ Error storing pending registration:', insertError);
      return { 
        success: false, 
        error: 'Failed to start registration. Please try again.' 
      };
    }

    console.log('✅ Pending registration stored successfully');

    try {
      const emailResult = await sendVerificationEmail(normalizedEmail, verificationCode);
      
      if (emailResult.success) {
        console.log('✅ Verification email sent successfully!');
      } else {
        console.error('❌ Failed to send verification email:', emailResult.error);
      }
    } catch (emailError) {
      console.error('❌ Email sending error:', emailError);
    }

    console.log('✅ Pre-registration complete! Verification email sent.');
    
    return { 
      success: true, 
      message: 'Verification code sent! Please check your email.',
      requiresVerification: true
    };
    
  } catch (error: any) {
    console.error('❌ Error in registerUser:', error);
    return { 
      success: false, 
      error: error.message || 'Registration failed. Please try again.' 
    };
  }
};

// ============================================================
// VERIFY REGISTRATION CODE - STEP 2: CREATE ACCOUNT
// ============================================================

export const verifyRegistrationCode = async (email: string, code: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    console.log('🔍 Verifying registration code for:', normalizedEmail);
    
    if (!normalizedEmail) {
      return { success: false, error: 'Email is required.' };
    }
    
    if (!code || code.length !== 6) {
      return { success: false, error: 'Please enter a valid 6-digit verification code.' };
    }

    const { data: pendingData, error: pendingError } = await supabase
      .from('pending_registrations')
      .select('*')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (pendingError || !pendingData) {
      console.error('❌ Pending registration not found:', pendingError);
      return { success: false, error: 'No pending registration found. Please register again.' };
    }

    if (pendingData.verification_code !== code) {
      console.log('❌ Invalid code. Expected:', pendingData.verification_code, 'Got:', code);
      return { success: false, error: 'Invalid verification code.' };
    }

    const expiresAt = new Date(pendingData.verification_code_expires_at);
    if (new Date() > expiresAt) {
      return { success: false, error: 'Verification code has expired. Please request a new one.' };
    }

    console.log('📝 Creating Auth user for verified email:', normalizedEmail);

    let authData = null;
    let authError = null;

    if (supabaseAdmin) {
      try {
        const { data, error } = await supabaseAdmin.auth.admin.createUser({
          email: normalizedEmail,
          password: pendingData.password_hash,
          email_confirm: true,
          user_metadata: {
            full_name: pendingData.full_name,
          },
        });
        
        if (error) {
          console.error('❌ Admin API error:', error);
          authError = error;
        } else {
          authData = { user: data.user };
          console.log('✅ User created with Admin API:', data.user.id);
        }
      } catch (adminErr) {
        console.error('❌ Admin API exception:', adminErr);
        authError = adminErr as any;
      }
    }

    if (!authData) {
      try {
        const result = await supabase.auth.signUp({
          email: normalizedEmail,
          password: pendingData.password_hash,
          options: {
            data: {
              full_name: pendingData.full_name,
            },
          },
        });

        if (result.error) {
          console.error('❌ Signup error:', result.error);
          authError = result.error;
        } else {
          authData = result.data;
          console.log('✅ Regular signup successful!');
        }
      } catch (err) {
        console.error('❌ Signup exception:', err);
        authError = err as any;
      }
    }

    if (!authData?.user) {
      console.error('❌ No auth data returned');
      
      let errorMessage = 'Failed to create account. Please try again.';
      if (authError?.message?.includes('already registered')) {
        errorMessage = 'This email is already registered. Please login instead.';
      } else if (authError?.message?.includes('rate limit')) {
        errorMessage = 'Too many registration attempts. Please wait a few minutes and try again.';
      }
      
      return { 
        success: false, 
        error: errorMessage
      };
    }

    console.log('✅ User authenticated with ID:', authData.user.id);

    console.log('📝 Creating user_data record...');
    
    const nowIso = new Date().toISOString();
    const payload = {
      email: normalizedEmail,
      auth_user_id: authData.user.id,
      full_name: pendingData.full_name,
      email_verified: true,
      is_verified: true,
      created_at: nowIso,
      updated_at: nowIso,
      role: 'User',
      permissions: ['Seasonal Forecast', 'Paint Analyzer'],
      contacts: [],
      login_count: 0,
      login_history: [],
    };

    let newData = null;

    if (supabaseAdmin) {
      try {
        const { data, error } = await supabaseAdmin
          .from('user_data')
          .upsert(payload, { onConflict: 'email' })
          .select();

        if (!error && data) {
          newData = data;
          console.log('✅ user_data created using Admin client');
        }
      } catch (err) {
        console.error('❌ Admin client exception:', err);
      }
    }

    if (!newData) {
      try {
        const { data, error } = await supabase
          .from('user_data')
          .upsert(payload, { onConflict: 'email' })
          .select();

        if (!error && data) {
          newData = data;
          console.log('✅ user_data created using regular client');
        }
      } catch (err) {
        console.error('❌ Regular client exception:', err);
      }
    }

    const dbClient = supabaseAdmin || supabase;
    await dbClient.from('paint_table').upsert({
      email: normalizedEmail,
      batch_size: 0.1,
      analysis_history: [],
      updated_at: nowIso,
    }, { onConflict: 'email' });

    await dbClient.from('sales_table').upsert({
      email: normalizedEmail,
      updated_at: nowIso,
    }, { onConflict: 'email' });

    if (!newData) {
      console.warn('⚠️ Could not create user_data, but Auth user was created');
    }

    await supabase
      .from('pending_registrations')
      .delete()
      .eq('email', normalizedEmail);

    console.log('✅ Account verified and created successfully for:', normalizedEmail);
    
    return { 
      success: true, 
      data: newData?.[0] || null,
      message: 'Account created successfully! Please login.'
    };
    
  } catch (error: any) {
    console.error('❌ Verification error:', error);
    return { success: false, error: error.message || 'Verification failed. Please try again.' };
  }
};

// ============================================================
// RESEND VERIFICATION CODE
// ============================================================

export const resendVerificationCode = async (email: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    console.log('📤 Resending verification code for:', normalizedEmail);
    
    if (!normalizedEmail) {
      return { success: false, error: 'Email is required.' };
    }

    const { data: pendingData, error: pendingError } = await supabase
      .from('pending_registrations')
      .select('*')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (pendingError || !pendingData) {
      console.error('❌ Pending registration not found:', pendingError);
      return { success: false, error: 'No pending registration found. Please register again.' };
    }

    const newCode = generatePIN();
    console.log('🔑 Generated new verification code:', newCode);
    
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 10);

    const { error: updateError } = await supabase
      .from('pending_registrations')
      .update({
        verification_code: newCode,
        verification_code_expires_at: expiresAt.toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('email', normalizedEmail);

    if (updateError) {
      console.error('❌ Error updating verification code:', updateError);
      return { success: false, error: 'Failed to resend code. Please try again.' };
    }

    console.log(`📧 New verification code for ${normalizedEmail}: ${newCode}`);
    
    try {
      const emailResult = await sendVerificationEmail(normalizedEmail, newCode);
      
      if (!emailResult.success) {
        console.error('❌ Failed to resend verification email:', emailResult.error);
        return { 
          success: true, 
          message: 'Code generated but email delivery failed. Please check console for the code.',
          warning: true
        };
      }
    } catch (emailError) {
      console.error('❌ Email sending error:', emailError);
      return { 
        success: true, 
        message: 'Code generated but email delivery failed. Please check console for the code.',
        warning: true
      };
    }

    console.log('✅ Verification code resent successfully');
    return { success: true };
  } catch (error: any) {
    console.error('❌ Resend verification error:', error);
    return { success: false, error: error.message || 'Failed to resend code. Please try again.' };
  }
};

// ============================================================
// LOGIN USER
// ============================================================

export const loginUser = async (email: string, password: string) => {
  console.log('🔑 Logging in user:', email);
  
  try {
    const normalizedEmail = email.toLowerCase().trim();
    
    if (!normalizedEmail) {
      return { success: false, error: 'Please enter your email address.' };
    }
    
    if (!password || password.length === 0) {
      return { success: false, error: 'Please enter your password.' };
    }
    
    if (password.length < 6) {
      return { success: false, error: 'Password must be at least 6 characters.' };
    }

    console.log('📡 Attempting login with Auth...');
    let authData = null;
    let authError = null;
    let retries = 3;
    
    while (retries > 0) {
      try {
        const result = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password: password,
        });
        
        if (result.error) {
          console.log('❌ Login attempt failed:', result.error.message);
          
          if (result.error.message.includes('rate limit')) {
            console.log(`⚠️ Rate limit hit, waiting 2 seconds... (${retries} retries left)`);
            await wait(2000);
            retries--;
            continue;
          }
          
          authError = result.error;
          break;
        }
        
        authData = result.data;
        console.log('✅ Login successful!');
        break;
      } catch (err) {
        console.error('❌ Auth login error:', err);
        if (retries > 1) {
          await wait(2000);
          retries--;
          continue;
        }
        authError = err as any;
        break;
      }
    }

    if (authError || !authData) {
      console.error('❌ Auth login error:', authError);
      
      let errorMessage = '';
      
      if (authError?.message?.includes('Invalid login credentials')) {
        const authCheck = await checkAuthUserExists(normalizedEmail);
        errorMessage = authCheck.exists
          ? 'Incorrect password. Please try again.'
          : 'No account found with this email address. Please check your email or register.';
      } else if (authError?.message?.includes('Email not confirmed')) {
        errorMessage = 'Please verify your email address before logging in. Check your inbox for the confirmation link.';
      } else if (authError?.message?.includes('rate limit')) {
        errorMessage = 'Too many login attempts. Please wait a few minutes and try again.';
      } else if (authError?.message?.includes('user not found')) {
        errorMessage = 'No account found with this email address. Please check your email or register.';
      } else {
        errorMessage = authError?.message || 'Login failed. Please try again.';
      }
      
      return { 
        success: false, 
        error: errorMessage
      };
    }

    console.log('✅ Auth login successful:', authData.user.id);

    const meta = authData.user.user_metadata || {};
    const nowIso = new Date().toISOString();

    const { data: existingUserRow } = await supabase
      .from('user_data')
      .select('*')
      .eq('email', normalizedEmail)
      .maybeSingle();

    const existingHistory = Array.isArray(existingUserRow?.login_history)
      ? existingUserRow.login_history
      : Array.isArray(meta.login_history)
        ? meta.login_history
        : [];
    const firstLoginAt =
      existingUserRow?.first_login_at ||
      meta.first_login_at ||
      authData.user.created_at ||
      nowIso;
    const updatedLoginHistory = [...existingHistory, nowIso];
    const baseCount =
      typeof existingUserRow?.login_count === 'number'
        ? existingUserRow.login_count
        : typeof meta.login_count === 'number'
          ? meta.login_count
          : existingHistory.length;
    const updatedLoginCount = baseCount + 1;

    const userRowPayload = {
      email: normalizedEmail,
      auth_user_id: authData.user.id,
      full_name: existingUserRow?.full_name || meta.full_name || normalizedEmail,
      role: existingUserRow?.role || meta.role || 'Owner',
      permissions: existingUserRow?.permissions || meta.permissions || ['Seasonal Forecast', 'Paint Analyzer'],
      contacts: existingUserRow?.contacts || meta.contacts || [],
      phone: existingUserRow?.phone || meta.phone || '',
      location: existingUserRow?.location || meta.location || '',
      address: existingUserRow?.address || meta.address || '',
      join_date: existingUserRow?.join_date || meta.join_date || '',
      employee_id: existingUserRow?.employee_id || meta.employee_id || '',
      profile_picture: existingUserRow?.profile_picture ?? meta.profile_picture ?? null,
      email_verified: authData.user.email_confirmed_at !== null,
      is_verified: true,
      created_at: existingUserRow?.created_at || meta.created_at || authData.user.created_at || nowIso,
      updated_at: nowIso,
      first_login_at: firstLoginAt,
      last_login_at: nowIso,
      login_count: updatedLoginCount,
      login_history: updatedLoginHistory,
    };

    const { data: savedUserRow } = await supabase
      .from('user_data')
      .upsert(userRowPayload, { onConflict: 'email' })
      .select('*')
      .maybeSingle();

    const data = savedUserRow || userRowPayload;

    console.log('✅ User logged in successfully!');
    
    const { password: _, ...userWithoutPassword } = data || {};
    
    return { 
      success: true, 
      user: userWithoutPassword,
      token: authData.session?.access_token || ''
    };
  } catch (error: any) {
    console.error('❌ Error logging in:', error);
    return { 
      success: false, 
      error: error.message || 'An unexpected error occurred. Please try again.' 
    };
  }
};

// ============================================================
// PASSWORD RESET FUNCTIONS
// ============================================================

export const saveResetToken = async (email: string, token: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    
    await supabase
      .from('password_reset_tokens')
      .delete()
      .eq('email', normalizedEmail)
      .eq('used', false);

    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 10);

    const { data, error } = await supabase
      .from('password_reset_tokens')
      .insert({
        email: normalizedEmail,
        token: token,
        expires_at: expiresAt.toISOString(),
        used: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .select();

    if (error) {
      console.error('❌ Error saving reset token:', error);
      return { success: false, error: error.message };
    }

    return { success: true, data: data?.[0] || null };
  } catch (error: any) {
    console.error('❌ Error saving reset token:', error);
    return { success: false, error: error.message };
  }
};

export const verifyResetToken = async (email: string, token: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const now = new Date();

    const { data, error } = await supabase
      .from('password_reset_tokens')
      .select('*')
      .eq('email', normalizedEmail)
      .eq('token', token)
      .maybeSingle();

    if (error) {
      return { success: false, error: error.message };
    }

    if (!data) {
      return { success: false, error: 'Invalid or expired PIN' };
    }

    if (data.used) {
      return { success: false, error: 'PIN has already been used' };
    }

    const expiresAt = new Date(data.expires_at);
    if (now > expiresAt) {
      return { success: false, error: 'PIN has expired. Please request a new one.' };
    }

    await supabase
      .from('password_reset_tokens')
      .update({ 
        used: true,
        updated_at: new Date().toISOString()
      })
      .eq('id', data.id);

    return { success: true, data };
  } catch (error: any) {
    console.error('❌ Error verifying token:', error);
    return { success: false, error: error.message };
  }
};

export const completePasswordReset = async (email: string, newPassword: string) => {
  console.log('🔄 Complete password reset for:', email);
  
  try {
    const normalizedEmail = email.toLowerCase().trim();
    
    if (!normalizedEmail) {
      return { success: false, error: 'Email is required.' };
    }
    
    if (!newPassword || newPassword.length === 0) {
      return { success: false, error: 'Please enter a new password.' };
    }
    
    if (newPassword.length < 6) {
      return { success: false, error: 'Password must be at least 6 characters.' };
    }

    if (!supabaseAdmin) {
      console.error('❌ Admin client not available');
      return { success: false, error: 'Password reset service unavailable. Please try again later.' };
    }

    console.log('🔍 Finding user in Auth...');
    const { data: userList, error: listError } = await supabaseAdmin.auth.admin.listUsers();
    
    if (listError) {
      console.error('❌ Error listing users:', listError);
      return { success: false, error: 'Failed to find user. Please try again.' };
    }

    const user = userList?.users?.find((u: any) => u.email === normalizedEmail);
    
    if (!user) {
      console.log('❌ User not found in Auth');
      return { success: false, error: 'No account found with this email address.' };
    }

    console.log('👤 Found Auth user:', user.id);

    console.log('🔐 Updating Auth password...');
    const { error: authError } = await supabaseAdmin.auth.admin.updateUserById(
      user.id,
      { password: newPassword }
    );
    
    if (authError) {
      console.error('❌ Error updating auth password:', authError);
      return { 
        success: false, 
        error: 'Failed to update password. Please try again.' 
      };
    }
    
    console.log('✅ Auth password updated successfully');

    await supabase
      .from('password_reset_tokens')
      .delete()
      .eq('email', normalizedEmail);

    console.log('✅ Password reset completed successfully!');
    
    return { 
      success: true, 
      message: 'Password reset successfully! Please login with your new password.',
      verified: true
    };
    
  } catch (error: any) {
    console.error('❌ Error in completePasswordReset:', error);
    return { 
      success: false, 
      error: error.message || 'An unexpected error occurred. Please try again.' 
    };
  }
};

export const sendPasswordResetEmailWithPIN = async (email: string, pin: string) => {
  console.log('📧 Sending password reset PIN to:', email);
  console.log(`🔑 PIN: ${pin}`);
  
  const result = await sendPasswordResetEmail(email, pin);
  
  if (result.success) {
    console.log('✅ Password reset email sent successfully');
  } else {
    console.error('❌ Failed to send password reset email:', result.error);
  }
  
  return result;
};

// ============================================================
// USER DATA FUNCTIONS (Stored in public.user_data)
// ============================================================

export const getUserData = async (email: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const { data, error } = await supabase
      .from('user_data')
      .select('*')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (error) {
      console.error('❌ Error getting user_data:', error);
      return null;
    }

    if (data) {
      return {
        ...data,
        login_count: data.login_count ?? 0,
        login_history: Array.isArray(data.login_history) ? data.login_history : [],
      };
    }

    return null;
  } catch (error: any) {
    console.error('❌ Error getting user data:', error);
    return null;
  }
};

export const getUserDisplayName = async (email: string): Promise<string | null> => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const { data, error } = await supabase
      .from('user_data')
      .select('full_name')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (!error && data?.full_name) {
      return data.full_name;
    }

    if (supabaseAdmin) {
      const { data: adminData } = await supabaseAdmin
        .from('user_data')
        .select('full_name')
        .eq('email', normalizedEmail)
        .maybeSingle();

      if (adminData?.full_name) {
        return adminData.full_name;
      }
    }

    return null;
  } catch {
    return null;
  }
};

export const saveUserData = async (email: string, data: any) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const {
      password,
      inventory_data,
      inventory_data_name,
      color_analysis,
      uploaded_image,
      uploaded_file_name,
      uploaded_file_size,
      batch_size,
      sales_data,
      sales_data_name,
      forecast,
      best_selling_products,
      slow_moving_products,
      stock_recommendations,
      marketing_strategies,
      ...cleanData
    } = data || {};

    const payload = {
      email: normalizedEmail,
      ...cleanData,
      updated_at: new Date().toISOString(),
    };

    const { error } = await supabase
      .from('user_data')
      .upsert(payload, { onConflict: 'email' });

    if (error) throw error;
    return true;
  } catch (error: any) {
    console.error('❌ Error saving user data:', error);
    return false;
  }
};

export const confirmUserEmail = async (email: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    if (!supabaseAdmin) return { success: false, error: 'Admin client not available' };
    const { data: userList, error: listError } = await supabaseAdmin.auth.admin.listUsers();
    if (listError) return { success: false, error: listError.message };
    const user = userList?.users?.find((u: any) => u.email === normalizedEmail);
    if (!user) return { success: false, error: 'User not found' };

    const { error: updateError } = await supabaseAdmin.auth.admin.updateUserById(user.id, { email_confirm: true });
    if (updateError) return { success: false, error: updateError.message };

    await supabaseAdmin
      .from('user_data')
      .update({ email_verified: true, is_verified: true, updated_at: new Date().toISOString() })
      .eq('email', normalizedEmail);

    return { success: true, message: 'Email confirmed successfully!' };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
};

export const forceSyncUser = async (email: string) => {
  const res = await checkAuthUserExists(email);
  if (!res.exists) return { success: false, error: 'User not found in Auth' };
  const normalizedEmail = email.toLowerCase().trim();
  const existing = await getUserData(normalizedEmail);
  if (!existing && res.user) {
    await saveUserData(normalizedEmail, {
      auth_user_id: res.user.id,
      full_name: res.user.user_metadata?.full_name || normalizedEmail,
      email_verified: res.user.email_confirmed_at !== null,
      is_verified: true,
      created_at: res.user.created_at || new Date().toISOString(),
    });
  }
  return { success: true, message: 'User is in sync with Supabase Auth and user_data' };
};

export const deleteUserPermanently = async (email: string) => {
  try {
    if (!supabaseAdmin) {
      return { success: false, error: 'Admin client not available' };
    }

    const normalizedEmail = email.toLowerCase().trim();
    const { data: userList } = await supabaseAdmin.auth.admin.listUsers();
    const user = userList?.users?.find((u: any) => u.email === normalizedEmail);

    if (user) {
      const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(user.id);
      if (authError) {
        return { success: false, error: authError.message };
      }
    }

    await supabaseAdmin.from('paint_table').delete().eq('email', normalizedEmail);
    await supabaseAdmin.from('sales_table').delete().eq('email', normalizedEmail);
    await supabase.from('password_reset_tokens').delete().eq('email', normalizedEmail);
    await supabaseAdmin.from('user_data').delete().eq('email', normalizedEmail);

    return {
      success: true,
      message: 'User permanently deleted from Auth, user_data, paint_table, sales_table, and password_reset_tokens',
    };
  } catch (error: any) {
    console.error('❌ Error permanently deleting user:', error);
    return { success: false, error: error.message };
  }
};

// ============================================================
// PAINT ANALYZER FUNCTIONS (D1: paint_table)
// ============================================================

const MAX_STORED_IMAGE_CHARS = 50000;
const MAX_ACTIVE_IMAGE_CHARS = 150000;

const compressThumbnailDataUrl = async (
  imageUrl?: string | null,
  maxChars: number = MAX_STORED_IMAGE_CHARS,
  maxDim: number = 256
): Promise<string | null> => {
  if (!imageUrl || typeof imageUrl !== 'string') return null;
  if (
    imageUrl.length <= maxChars ||
    !imageUrl.startsWith('data:image/') ||
    typeof document === 'undefined' ||
    typeof Image === 'undefined'
  ) {
    return imageUrl;
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const width = Math.max(1, Math.round((img.width || maxDim) * scale));
        const height = Math.max(1, Math.round((img.height || maxDim) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const compressed = canvas.toDataURL('image/jpeg', 0.72);
        resolve(compressed.length <= maxChars ? compressed : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = imageUrl;
  });
};

const upsertPaintTableWithFallback = async (payload: Record<string, any>) => {
  const { primary, fallback } = await getPreferredDbClient(payload.email);
  const clients = fallback ? [primary, fallback] : [primary];
  let lastError: any = null;

  for (let attempt = 0; attempt < clients.length; attempt++) {
    try {
      const { error } = await clients[attempt]
        .from('paint_table')
        .upsert(payload, { onConflict: 'email' });

      if (!error) return;
      lastError = error;
    } catch (err) {
      lastError = err;
    }
    if (attempt < clients.length - 1) {
      await wait(500);
    }
  }

  throw lastError || new Error('Failed to upsert paint_table');
};

export const savePaintAnalyzerData = async (email: string, data: {
  inventory_data?: any[];
  inventory_data_name?: string;
  color_analysis?: any;
  uploaded_image?: string;
  uploaded_file_name?: string;
  uploaded_file_size?: string;
  batch_size?: number;
  last_fetched?: string | null;
}) => {
  console.log('🎨 Saving Paint Analyzer data to paint_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();
    const compactUploadedImage = await compressThumbnailDataUrl(
      data.uploaded_image,
      MAX_ACTIVE_IMAGE_CHARS,
      640
    );

    const payload = {
      email: normalizedEmail,
      inventory_data: data.inventory_data || null,
      inventory_data_name: data.inventory_data_name || null,
      color_analysis: data.color_analysis || null,
      uploaded_image: compactUploadedImage,
      uploaded_file_name: data.uploaded_file_name || null,
      uploaded_file_size: data.uploaded_file_size || null,
      batch_size: data.batch_size || 0.1,
      last_fetched: data.last_fetched || null,
      updated_at: new Date().toISOString(),
    };

    await upsertPaintTableWithFallback(payload);

    console.log('✅ Paint Analyzer data saved successfully!');
    return true;
  } catch (error: any) {
    console.error('❌ Error saving Paint Analyzer data:', error);
    return false;
  }
};

export const getPaintAnalyzerData = async (email: string) => {
  console.log('🎨 Fetching Paint Analyzer data from paint_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();
    const columns =
      'inventory_data, inventory_data_name, color_analysis, uploaded_image, uploaded_file_name, uploaded_file_size, batch_size, last_fetched';

    const { primary, fallback } = await getPreferredDbClient(normalizedEmail);

    try {
      const { data, error } = await primary
        .from('paint_table')
        .select(columns)
        .eq('email', normalizedEmail)
        .maybeSingle();

      if (!error && (data || !fallback)) return data;
      if (error && !fallback) throw error;
    } catch (err) {
      if (!fallback) throw err;
    }

    const { data: fallbackData, error: fallbackError } = await fallback!
      .from('paint_table')
      .select(columns)
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (fallbackError) {
      console.error('❌ Supabase Error:', fallbackError);
      throw fallbackError;
    }

    return fallbackData;
  } catch (error: any) {
    console.error('❌ Error getting Paint Analyzer data:', error);
    return null;
  }
};

export const clearPaintAnalyzerData = async (email: string) => {
  console.log('🗑️ Clearing Paint Analyzer data in paint_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();

    await upsertPaintTableWithFallback({
      email: normalizedEmail,
      inventory_data: null,
      inventory_data_name: null,
      color_analysis: null,
      uploaded_image: null,
      uploaded_file_name: null,
      uploaded_file_size: null,
      batch_size: 0.1,
      last_fetched: null,
      updated_at: new Date().toISOString(),
    });

    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`paint_analyzer_snapshot_${normalizedEmail}`);
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(`paint_analyzer_snapshot_${normalizedEmail}`);
    }

    console.log('✅ Paint Analyzer data cleared successfully!');
    return true;
  } catch (error: any) {
    console.error('❌ Error clearing Paint Analyzer data:', error);
    return false;
  }
};

// ============================================================
// SALES FORECAST & PRESCRIPTIVE ANALYTICS FUNCTIONS (D2: sales_table)
// ============================================================

const upsertSalesTableWithFallback = async (payload: Record<string, any>) => {
  const { primary, fallback } = await getPreferredDbClient(payload.email);
  const clients = fallback ? [primary, fallback] : [primary];
  let lastError: any = null;

  for (let attempt = 0; attempt < clients.length; attempt++) {
    try {
      const { error } = await clients[attempt]
        .from('sales_table')
        .upsert(payload, { onConflict: 'email' });

      if (!error) return;
      lastError = error;
    } catch (err) {
      lastError = err;
    }
    if (attempt < clients.length - 1) {
      await wait(500);
    }
  }

  throw lastError || new Error('Failed to upsert sales_table');
};

export const saveSalesForecastData = async (email: string, data: {
  sales_data?: any[];
  sales_data_name?: string;
  forecast_data?: any;
  last_fetched?: string | null;
}) => {
  console.log('📊 Saving Seasonal Sales & Prescriptive Analytics data to sales_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();

    const payload = {
      email: normalizedEmail,
      sales_data: data.sales_data || null,
      sales_data_name: data.sales_data_name || null,
      forecast: data.forecast_data?.forecast ?? null,
      best_selling_products: data.forecast_data?.bestSellingProducts ?? null,
      slow_moving_products: data.forecast_data?.slowMovingProducts ?? null,
      stock_recommendations: data.forecast_data?.stockRecommendations ?? null,
      marketing_strategies: data.forecast_data?.marketingStrategies ?? null,
      last_fetched: data.last_fetched || null,
      updated_at: new Date().toISOString(),
    };

    await upsertSalesTableWithFallback(payload);

    console.log('✅ Sales & Prescriptive Analytics data saved successfully!');
    return true;
  } catch (error: any) {
    console.error('❌ Error saving Sales Forecast data:', error);
    return false;
  }
};

export const getSalesForecastData = async (email: string) => {
  console.log('📊 Fetching Seasonal Sales & Prescriptive Analytics data from sales_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();
    const columns =
      'sales_data, sales_data_name, forecast, best_selling_products, slow_moving_products, stock_recommendations, marketing_strategies, last_fetched';

    const { primary, fallback } = await getPreferredDbClient(normalizedEmail);

    let data: any = null;
    try {
      const res = await primary
        .from('sales_table')
        .select(columns)
        .eq('email', normalizedEmail)
        .maybeSingle();

      if (!res.error) {
        data = res.data;
      } else if (!fallback) {
        throw res.error;
      }
    } catch (err) {
      if (!fallback) throw err;
    }

    if (!data && fallback) {
      const fallbackRes = await fallback
        .from('sales_table')
        .select(columns)
        .eq('email', normalizedEmail)
        .maybeSingle();

      if (fallbackRes.error) {
        console.error('❌ Supabase Error (sales_table):', fallbackRes.error);
        throw fallbackRes.error;
      }
      data = fallbackRes.data;
    }

    if (!data) {
      return null;
    }

    const hasForecastOrPrescriptive = Boolean(
      data.forecast ||
      data.best_selling_products ||
      data.slow_moving_products ||
      data.stock_recommendations ||
      data.marketing_strategies
    );

    return {
      sales_data: data.sales_data ?? null,
      sales_data_name: data.sales_data_name ?? null,
      forecast_data: hasForecastOrPrescriptive
        ? {
            forecast: data.forecast ?? [],
            bestSellingProducts: data.best_selling_products ?? [],
            slowMovingProducts: data.slow_moving_products ?? [],
            stockRecommendations: data.stock_recommendations ?? [],
            marketingStrategies: data.marketing_strategies ?? [],
          }
        : null,
      last_fetched: data.last_fetched || null,
    };
  } catch (error: any) {
    console.error('❌ Error getting Sales Forecast data:', error);
    return null;
  }
};

export const clearSalesForecastData = async (email: string) => {
  console.log('🗑️ Clearing sales_table data for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();

    await upsertSalesTableWithFallback({
      email: normalizedEmail,
      sales_data: null,
      sales_data_name: null,
      forecast: null,
      best_selling_products: null,
      slow_moving_products: null,
      stock_recommendations: null,
      marketing_strategies: null,
      last_fetched: null,
      updated_at: new Date().toISOString(),
    });

    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`sales_forecast_snapshot_${normalizedEmail}`);
    }
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(`sales_forecast_snapshot_${normalizedEmail}`);
    }

    console.log('✅ sales_table data cleared successfully!');
    return true;
  } catch (error: any) {
    console.error('❌ Error clearing Sales Forecast data:', error);
    return false;
  }
};

// ============================================================
// USER PROFILE FUNCTIONS (Stored in public.user_data)
// ============================================================

export const saveUserProfile = async (email: string, profileData: any) => {
  console.log('📤 Saving user profile to user_data for:', email);

  try {
    const payload = {
      full_name: profileData.name || null,
      phone: profileData.phone || null,
      role: profileData.role || 'Owner',
      location: profileData.location || null,
      address: profileData.address || null,
      join_date: profileData.joinDate || null,
      employee_id: profileData.employeeId || null,
      permissions: profileData.permissions || ['Seasonal Forecast', 'Paint Analyzer'],
      contacts: profileData.contacts || [],
      profile_picture: profileData.profile_picture || null,
    };

    const ok = await saveUserData(email, payload);
    if (!ok) throw new Error('Failed to save profile to user_data');
    console.log('✅ User profile saved successfully!');
    return true;
  } catch (error: any) {
    console.error('❌ Error saving user profile:', error);
    return false;
  }
};

export const getUserProfile = async (email: string) => {
  console.log('📥 Fetching user profile from user_data for:', email);

  try {
    const data = await getUserData(email);
    if (!data) return null;

    return {
      name: data.full_name || 'Owner',
      phone: data.phone || '',
      role: data.role || 'Owner',
      location: data.location || '',
      address: data.address || '',
      joinDate: data.join_date || new Date().toLocaleDateString('en-US', {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }),
      employeeId: data.employee_id || `EMP-${Date.now().toString().slice(-6)}`,
      permissions: data.permissions || ['Seasonal Forecast', 'Paint Analyzer'],
      contacts: data.contacts || [],
      profile_picture: data.profile_picture || null,
    };
  } catch (error: any) {
    console.error('❌ Error getting user profile:', error);
    return null;
  }
};

export const saveProfilePicture = async (email: string, pictureData: string | null) => {
  return saveUserData(email, { profile_picture: pictureData || null });
};

export const getProfilePicture = async (email: string) => {
  const data = await getUserData(email);
  return data?.profile_picture || null;
};

// ============================================================
// PAINT ANALYSIS HISTORY FUNCTIONS (Stored inside D1: paint_table.analysis_history)
// ============================================================

const getPaintHistoryArray = async (normalizedEmail: string): Promise<any[]> => {
  const { primary, fallback } = await getPreferredDbClient(normalizedEmail);

  try {
    const { data, error } = await primary
      .from('paint_table')
      .select('analysis_history')
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (!error && (data || !fallback)) {
      return Array.isArray(data?.analysis_history) ? data.analysis_history : [];
    }
    if (error && !fallback) {
      throw error;
    }
  } catch (err) {
    if (!fallback) {
      throw err;
    }
  }

  const { data: fallbackData, error: fallbackError } = await fallback!
    .from('paint_table')
    .select('analysis_history')
    .eq('email', normalizedEmail)
    .maybeSingle();

  if (fallbackError) {
    throw fallbackError;
  }

  return Array.isArray(fallbackData?.analysis_history) ? fallbackData.analysis_history : [];
};

const savePaintHistoryArray = async (normalizedEmail: string, history: any[]) => {
  await upsertPaintTableWithFallback({
    email: normalizedEmail,
    analysis_history: history,
    updated_at: new Date().toISOString(),
  });
};

export const savePaintAnalysisHistory = async (email: string, analysisData: {
  image_url?: string;
  image_name?: string;
  color_hex: string;
  dominant_color: string;
  rgb: { r: number; g: number; b: number };
  paint_components: any[];
  application_guide: any;
  total_price: number;
  batch_size: number;
  analysis_date: string;
  custom_name?: string;
}) => {
  console.log('💾 Saving paint analysis history into paint_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();
    const nowIso = new Date().toISOString();
    const newId = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const compactImageUrl = await compressThumbnailDataUrl(analysisData.image_url);

    const entry = {
      id: newId,
      email: normalizedEmail,
      image_url: compactImageUrl,
      image_name: analysisData.image_name || null,
      color_hex: analysisData.color_hex,
      dominant_color: analysisData.dominant_color,
      rgb: analysisData.rgb,
      paint_components: analysisData.paint_components,
      application_guide: analysisData.application_guide,
      total_price: analysisData.total_price,
      batch_size: analysisData.batch_size,
      analysis_date: analysisData.analysis_date || nowIso,
      custom_name: analysisData.custom_name || `${analysisData.dominant_color} - ${analysisData.color_hex}`,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const existing = await getPaintHistoryArray(normalizedEmail);
    const updated = [entry, ...existing];
    await savePaintHistoryArray(normalizedEmail, updated);

    console.log('✅ Paint analysis history saved successfully!', entry.id);
    return { success: true, data: entry };
  } catch (error: any) {
    console.error('❌ Error saving paint analysis history:', error);
    return { success: false, error: error.message };
  }
};

export const getPaintAnalysisHistory = async (email: string) => {
  console.log('📥 Fetching paint analysis history from paint_table for user:', email);

  try {
    const normalizedEmail = email.toLowerCase().trim();
    const history = await getPaintHistoryArray(normalizedEmail);

    const hasOversizedImages = history.some(
      (item: any) => typeof item?.image_url === 'string' && item.image_url.length > MAX_STORED_IMAGE_CHARS
    );

    let normalizedHistory = history;
    if (hasOversizedImages) {
      normalizedHistory = await Promise.all(
        history.map(async (item: any) => {
          if (typeof item?.image_url === 'string' && item.image_url.length > MAX_STORED_IMAGE_CHARS) {
            const compact = await compressThumbnailDataUrl(item.image_url);
            return { ...item, image_url: compact };
          }
          return item;
        })
      );
      void savePaintHistoryArray(normalizedEmail, normalizedHistory).catch((err) =>
        console.warn('Could not persist compacted paint analysis thumbnails:', err)
      );
    }

    const sorted = [...normalizedHistory].sort((a, b) =>
      new Date(b.analysis_date || b.created_at || 0).getTime() -
      new Date(a.analysis_date || a.created_at || 0).getTime()
    );
    return { success: true, data: sorted };
  } catch (error: any) {
    console.error('❌ Error getting paint analysis history:', error);
    return { success: false, error: error.message, data: [] };
  }
};

export const getPaintAnalysisById = async (email: string, historyId: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const history = await getPaintHistoryArray(normalizedEmail);
    const found = history.find((item: any) => item.id === historyId) || null;
    return { success: true, data: found };
  } catch (error: any) {
    console.error('❌ Error getting paint analysis:', error);
    return { success: false, error: error.message, data: null };
  }
};

export const deletePaintAnalysisHistory = async (email: string, historyId: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const history = await getPaintHistoryArray(normalizedEmail);
    const filtered = history.filter((item: any) => item.id !== historyId);
    await savePaintHistoryArray(normalizedEmail, filtered);
    return { success: true };
  } catch (error: any) {
    console.error('❌ Error deleting paint analysis history:', error);
    return { success: false, error: error.message };
  }
};

export const clearAllPaintAnalysisHistory = async (email: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    await savePaintHistoryArray(normalizedEmail, []);
    return { success: true };
  } catch (error: any) {
    console.error('❌ Error clearing paint analysis history:', error);
    return { success: false, error: error.message };
  }
};

export const updatePaintAnalysisHistory = async (email: string, historyId: string, data: {
  custom_name?: string;
  image_url?: string;
  image_name?: string;
}) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const history = await getPaintHistoryArray(normalizedEmail);
    const nowIso = new Date().toISOString();
    const updated = history.map((item: any) => {
      if (item.id !== historyId) return item;
      return {
        ...item,
        ...(data.custom_name !== undefined ? { custom_name: data.custom_name } : {}),
        ...(data.image_url !== undefined ? { image_url: data.image_url } : {}),
        ...(data.image_name !== undefined ? { image_name: data.image_name } : {}),
        updated_at: nowIso,
      };
    });
    await savePaintHistoryArray(normalizedEmail, updated);
    return { success: true };
  } catch (error: any) {
    console.error('❌ Error updating paint analysis history:', error);
    return { success: false, error: error.message };
  }
};

export const findExistingAnalysisByColor = async (email: string, colorHex: string) => {
  try {
    const normalizedEmail = email.toLowerCase().trim();
    const targetHex = colorHex.toLowerCase();
    const history = await getPaintHistoryArray(normalizedEmail);
    const matches = history
      .filter((item: any) => String(item.color_hex || '').toLowerCase() === targetHex)
      .sort((a, b) =>
        new Date(b.analysis_date || b.created_at || 0).getTime() -
        new Date(a.analysis_date || a.created_at || 0).getTime()
      );
    return { success: true, data: matches[0] || null };
  } catch (error: any) {
    console.error('❌ Error finding existing analysis:', error);
    return { success: false, error: error.message, data: null };
  }
};
