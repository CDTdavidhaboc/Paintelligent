// src/app/App.tsx
import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { WeatherProvider } from "./context/WeatherContext";
import Layout from "./components/Layout";

import UserProfile from "./pages/UserProfile";

const Login = lazy(() => import("./pages/Login"));
const Register = lazy(() => import("./pages/Register"));
const ResetPassword = lazy(() => import("./pages/ResetPassword"));

function RouteFallback() {
  return (
    <div className="flex items-center justify-center min-h-[60vh]">
      <div className="text-center">
        <div className="size-10 border-4 border-[#1a4d2e] border-t-transparent rounded-full animate-spin mx-auto" />
        <p className="mt-3 text-sm text-gray-600">Loading module...</p>
      </div>
    </div>
  );
}

function AppRoutes() {
  const { isAuthenticated, loading } = useAuth();

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <div className="size-12 border-4 border-[#1a4d2e] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="mt-4 text-gray-600">Loading...</p>
        </div>
      </div>
    );
  }

  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
        {/* Public Routes */}
        <Route 
          path="/login" 
          element={!isAuthenticated ? <Login /> : <Navigate to="/paint-analyzer" replace />} 
        />
        <Route 
          path="/register" 
          element={!isAuthenticated ? <Register /> : <Navigate to="/paint-analyzer" replace />} 
        />
        
        {/* Reset Password Route - Public */}
        <Route 
          path="/reset-password" 
          element={<ResetPassword />} 
        />
        
        {/* Protected Routes */}
        <Route
          path="/*"
          element={
            isAuthenticated ? (
              <Layout />
            ) : (
              <Navigate to="/login" replace />
            )
          }
        >
          {/* Root redirects to paint-analyzer */}
          <Route index element={<Navigate to="/paint-analyzer" replace />} />
          
          {/* Main Routes */}
          <Route path="paint-analyzer" element={null} />
          <Route path="sales-forecasting" element={null} />
          <Route path="user-profile" element={<UserProfile />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

// ✅ AuthProvider and WeatherProvider wrap BrowserRouter
function App() {
  return (
    <AuthProvider>
      <WeatherProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </WeatherProvider>
    </AuthProvider>
  );
}

export default App;