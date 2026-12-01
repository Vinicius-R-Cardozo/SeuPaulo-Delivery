import { useEffect, useRef } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';
import { followAppPush } from '@/services/appPush';
import { ProtectedRoute } from '@/components/layout/ProtectedRoute';
import { PublicScreens } from '@/components/layout/PublicScreens';
import { PublicLegalDocument } from '@/components/legal/LegalDocuments';
import { About } from '@/pages/About';

import { Landing } from '@/pages/Landing';
import { CustomerLogin } from '@/pages/auth/CustomerLogin';
import { CustomerRegister } from '@/pages/auth/CustomerRegister';
import { VerifyEmail } from '@/pages/auth/VerifyEmail';
import { ForgotPassword } from '@/pages/auth/ForgotPassword';
import { ResetPassword } from '@/pages/auth/ResetPassword';

import { CustomerLayout } from '@/components/layout/CustomerLayout';
import { Home } from '@/pages/customer/Home';
import { Menu } from '@/pages/customer/Menu';
import { ProductDetail } from '@/pages/customer/ProductDetail';
import { Cart } from '@/pages/customer/Cart';
import { Checkout } from '@/pages/customer/Checkout';
import { Orders } from '@/pages/customer/Orders';
import { OrderTracking } from '@/pages/customer/OrderTracking';
import { OrderPayment } from '@/pages/customer/OrderPayment';
import { Addresses } from '@/pages/customer/Addresses';
import { Profile } from '@/pages/customer/Profile';

import { DriverLogin } from '@/pages/driver/auth/DriverLogin';
import { DriverRegister } from '@/pages/driver/auth/DriverRegister';
import { DriverLayout } from '@/components/layout/DriverLayout';
import { DriverHome } from '@/pages/driver/Home';
import { ActiveDelivery } from '@/pages/driver/ActiveDelivery';
import { DriverHistory } from '@/pages/driver/History';
import { DriverEarnings } from '@/pages/driver/Earnings';
import { DriverProfile } from '@/pages/driver/DriverProfile';

// O painel administrativo NÃO faz parte deste app — ele é um site próprio
// (pasta admin/, publicado no Vercel). Cliente e entregador não o acessam.

export function App() {
  const navigate = useNavigate();
  const currentNavigate = useRef(navigate);
  currentNavigate.current = navigate;
  const userId = useAuth().profile?.id;
  useEffect(() => {
    if (userId) return followAppPush(userId, path => currentNavigate.current(path));
  }, [userId]);

  return (
    <Routes>
      <Route element={<PublicScreens />}>
        <Route path="/" element={<Landing />} />
        <Route path="/login" element={<CustomerLogin />} />
        <Route path="/cadastro" element={<CustomerRegister />} />
        <Route path="/termos-de-uso" element={<PublicLegalDocument kind="terms" />} />
        <Route path="/politica-de-privacidade" element={<PublicLegalDocument kind="privacy" />} />
        <Route path="/verificar-email" element={<VerifyEmail />} />
        <Route path="/recuperar-senha" element={<ForgotPassword />} />
        <Route path="/reset" element={<ResetPassword role="customer" />} />
        <Route path="/entregador/login" element={<DriverLogin />} />
        <Route path="/entregador/cadastro" element={<DriverRegister />} />
        <Route path="/entregador/recuperar-senha" element={<ForgotPassword role="driver" />} />
        <Route path="/entregador/reset" element={<ResetPassword role="driver" />} />
      </Route>

      {/* ---------- Cliente ---------- */}
      <Route
        path="/app"
        element={
          <ProtectedRoute role="customer">
            <CustomerLayout />
          </ProtectedRoute>
        }
      >
        <Route index element={<Home />} />
        <Route path="cardapio" element={<Menu />} />
        <Route path="produto/:id" element={<ProductDetail />} />
        <Route path="carrinho" element={<Cart />} />
        <Route path="checkout" element={<Checkout />} />
        <Route path="pedidos" element={<Orders />} />
        <Route path="pedido/:id" element={<OrderTracking />} />
        <Route path="pedido/:id/pagamento" element={<OrderPayment />} />
        <Route path="enderecos" element={<Addresses />} />
        <Route path="perfil" element={<Profile />} />
        <Route path="perfil/sobre" element={<About />} />
      </Route>

      {/* ---------- Entregador ---------- */}
      <Route
        path="/entregador"
        element={
          <ProtectedRoute role="driver">
            <DriverLayout />
          </ProtectedRoute>
        }
      >
        <Route index element={<DriverHome />} />
        <Route path="entrega/:id" element={<ActiveDelivery />} />
        <Route path="historico" element={<DriverHistory />} />
        <Route path="ganhos" element={<DriverEarnings />} />
        <Route path="perfil" element={<DriverProfile />} />
        <Route path="perfil/sobre" element={<About />} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
