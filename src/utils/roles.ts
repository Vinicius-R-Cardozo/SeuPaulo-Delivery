import type { Profile, Role } from '@/types';

export function hasRole(profile: Profile, role: Role) {
  return profile.role === role ||
    (role === 'customer' && profile.role === 'driver' && profile.customerEnabled === true) ||
    (role === 'driver' && profile.role === 'customer' && profile.driverEnabled === true);
}

// Apenas uma preferência de navegação. As permissões vêm do perfil restaurado.
export function rememberArea(profile: Profile, role: Role) {
  if (role === 'admin' || !hasRole(profile, role)) return;
  try {
    localStorage.setItem(`spd_area:${profile.id}`, role);
  } catch { /* O armazenamento pode estar indisponível. */ }
}

export function homeFor(profile: Profile) {
  let role = profile.role;
  try {
    const saved = localStorage.getItem(`spd_area:${profile.id}`);
    if ((saved === 'customer' || saved === 'driver') && hasRole(profile, saved)) role = saved;
  } catch { /* Usa o papel principal. */ }
  return role === 'driver' ? '/entregador' : '/app';
}
