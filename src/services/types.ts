import type {
  Address,
  AppNotification,
  Category,
  Coupon,
  DeliveryOffer,
  Driver,
  DriverVehicle,
  Order,
  OrderStatus,
  Product,
  Profile,
  Role,
  CartItem,
  FulfillmentType,
  PaymentMethod,
  PaymentSession,
  DriverPayoutStatus,
  DriverTransfer,
  LatLng,
  DriverStatus,
  DeliveryVehicle,
  DriverApplication,
  ApplicationAddress,
  CnhInfo,
  MotoInfo,
  BikeInfo,
} from '@/types';
import type { CapturedMedia } from '@/components/onboarding/capture';

export interface AuthSession {
  profile: Profile;
}

export type LegalDocumentKind = 'terms' | 'privacy';
export type LegalRevisions = Record<LegalDocumentKind, number>;

/* ------------------ Cadastro de entregador (onboarding) ------------------ */

export interface DriverApplicationInput {
  legalAcceptance: LegalRevisions;
  /** senha da nova conta do entregador */
  password: string;
  vehicle: DeliveryVehicle;
  fullName: string;
  cpf: string;
  birthDate: string;
  email: string;
  phone: string;
  address: ApplicationAddress;
  cnh: CnhInfo | null;
  moto?: MotoInfo | null;
  bike?: BikeInfo | null;
  /** Selfie e documentos enviados para conferência. */
  documents: CapturedMedia[];
}

export interface DriverRegistration {
  profile: Profile;
  application: DriverApplication;
}

export interface ReviewDecision {
  // 'confirm' = mini-aprovação: confirma um cadastro que já foi aprovado
  // automaticamente pela triagem (o entregador já está operando).
  action: 'approve' | 'confirm' | 'reject' | 'request_resubmission';
  reason?: string;
}

export interface SignUpInput {
  fullName: string;
  email: string;
  phone: string;
  password: string;
  role: Role;
  /** dados extras do entregador */
  driver?: {
    vehicleType: Driver['vehicleType'];
    plate: string;
    model: string;
    color: string;
  };
}

export interface CreateOrderInput {
  idempotencyKey: string;
  customer: Profile;
  items: CartItem[];
  fulfillment: FulfillmentType;
  address: Address | null;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  couponCode?: string;
  paymentMethod: PaymentMethod;
  changeFor?: number;
}

export type Unsubscribe = () => void;

/**
 * Contrato único de dados. A UI só conhece esta interface — nunca o Supabase
 * nem o localStorage diretamente. Isso permite trocar o backend por env var.
 */
export interface DataRepository {
  /* ---- Auth ---- */
  getSession(): Promise<AuthSession | null>;
  signIn(email: string, password: string, role?: Role): Promise<AuthSession>;
  signUp(input: SignUpInput): Promise<AuthSession>;
  signOut(): Promise<void>;
  updateProfile(userId: string, patch: Partial<Profile>): Promise<Profile>;
  changePassword(userId: string, current: string, next: string): Promise<void>;
  getProfileById(id: string): Promise<Profile | null>;
  getCustomers(): Promise<Profile[]>;

  /* ---- Verificação de e-mail no cadastro do cliente ---- */
  /**
   * Inicia o cadastro do cliente: valida os dados, checa duplicidade, gera um
   * código de 6 dígitos, envia por e-mail e deixa a conta PENDENTE de
   * verificação. Devolve quando o código expira (nunca o código em si).
   */
  startCustomerSignup(input: SignUpInput & { legalAcceptance: LegalRevisions }): Promise<{ expiresAt: string }>;
  /** Valida o código no backend; se correto e no prazo, ativa a conta. */
  verifyCustomerEmail(email: string, code: string): Promise<void>;
  /** Invalida o código anterior e envia um novo, reiniciando o prazo. */
  resendCustomerCode(email: string): Promise<{ expiresAt: string }>;

  /* ---- Cardápio ---- */
  getCategories(): Promise<Category[]>;
  getProducts(): Promise<Product[]>;
  getProduct(id: string): Promise<Product | null>;
  upsertProduct(product: Product): Promise<Product>;
  deleteProduct(id: string): Promise<void>;
  setProductAvailability(id: string, available: boolean): Promise<void>;

  /* ---- Endereços ---- */
  getAddresses(userId: string): Promise<Address[]>;
  saveAddress(address: Address): Promise<Address>;
  deleteAddress(id: string): Promise<void>;
  setDefaultAddress(userId: string, addressId: string): Promise<void>;

  /* ---- Cupons ---- */
  getCoupons(): Promise<Coupon[]>;
  validateCoupon(code: string, subtotal: number): Promise<Coupon>;

  /* ---- Pedidos ---- */
  createOrder(input: CreateOrderInput): Promise<Order>;
  getOrder(id: string): Promise<Order | null>;
  getOrdersByCustomer(customerId: string): Promise<Order[]>;
  getOrdersByDriver(driverId: string): Promise<Order[]>;
  getAllOrders(): Promise<Order[]>;
  /** Ofertas de entrega confirmadas e ainda sem entregador. */
  getAvailableDeliveries(): Promise<DeliveryOffer[]>;
  updateOrderStatus(id: string, status: OrderStatus, note?: string): Promise<Order>;
  cancelOrder(id: string, reason?: string): Promise<Order>;
  /** Código de entrega do pedido — só o cliente dono consegue ler (RLS). */
  getDeliveryCode(orderId: string): Promise<string | null>;
  /** Confirma a entrega validando o código no backend (não no frontend). */
  confirmDelivery(orderId: string, code: string): Promise<{ ok: boolean; error?: string }>;

  /* ---- Pagamentos pelo app (Stripe) ---- */
  /** Prepara o pagamento: gera o Pix (QR) ou devolve o client secret do cartão. */
  startPayment(orderId: string, method: 'pix' | 'card'): Promise<PaymentSession>;
  /** Confere na Stripe se o pedido já foi pago. */
  syncPayment(orderId: string): Promise<PaymentSession>;
  /** Situação da conta de recebimento do entregador logado. */
  getDriverPayoutStatus(): Promise<DriverPayoutStatus>;
  /** Link do cadastro da conta de recebimento (Stripe). */
  startDriverPayoutOnboarding(): Promise<string>;
  /** Link do painel da Stripe onde o entregador vê os saques. */
  openDriverPayoutDashboard(): Promise<string>;
  getDriverTransfers(driverId: string): Promise<DriverTransfer[]>;

  /* ---- Entregadores ---- */
  getDrivers(): Promise<Driver[]>;
  getDriver(id: string): Promise<Driver | null>;
  subscribeDriver(id: string, cb: (driver: Driver | null) => void): Unsubscribe;
  setDriverStatus(id: string, status: DriverStatus): Promise<Driver>;
  getDriverVehicles(driverId: string): Promise<DriverVehicle[]>;
  submitVehicle(driverId: string, vehicle: Pick<DriverVehicle, 'vehicle_type' | 'model' | 'plate' | 'color' | 'model_year' | 'bike_kind'>, documents: CapturedMedia[]): Promise<void>;
  setDriverOnline(id: string, online: boolean, vehicleId?: string): Promise<Driver>;
  setDriverLocation(id: string, location: LatLng): Promise<Driver>;

  /* ---- Cadastro/onboarding de entregador ---- */
  /** Cria a conta, envia os documentos e abre a candidatura para análise. */
  registerDriver(input: DriverApplicationInput): Promise<DriverRegistration>;
  /** Candidatura do próprio entregador (acompanhamento no app). */
  getDriverApplication(userId: string): Promise<DriverApplication | null>;
  resubmitDriverDocuments(application: DriverApplication, documents: CapturedMedia[]): Promise<DriverApplication>;
  /** Todas as candidaturas (painel administrativo). */
  getDriverApplications(): Promise<DriverApplication[]>;
  /** Decisão do administrador; registra no histórico de auditoria. */
  reviewDriverApplication(
    id: string,
    decision: ReviewDecision,
    adminId: string,
  ): Promise<DriverApplication>;
  /** URL temporária e autenticada para o admin ver um documento privado. */
  getDocumentUrl(path: string): Promise<string | null>;

  /* ---- Notificações ---- */
  getNotifications(userId: string): Promise<AppNotification[]>;
  subscribeNotifications(userId: string, cb: (items: AppNotification[]) => void): Unsubscribe;
  markNotificationsRead(userId: string, ids: string[]): Promise<void>;

  /* ---- Realtime ---- */
  subscribeOrder(orderId: string, cb: (order: Order | null) => void): Unsubscribe;
  subscribeOrders(cb: (orders: Order[]) => void): Unsubscribe;
  subscribeDriverOrders(driverId: string, cb: (orders: Order[]) => void): Unsubscribe;
  subscribeAvailableDeliveries(cb: (offers: DeliveryOffer[]) => void): Unsubscribe;
}
