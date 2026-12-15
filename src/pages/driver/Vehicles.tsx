import { useEffect, useState } from 'react';
import { Bike, CircleCheck, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { PhotoCapture } from '@/components/onboarding/PhotoCapture';
import type { CapturedMedia } from '@/components/onboarding/capture';
import { useToast } from '@/providers/ToastProvider';
import { repository } from '@/services';
import type { Driver, DriverRegistrationDocumentKind, DriverVehicle, DeliveryVehicle, BikeKind } from '@/types';
import { formatPlate } from '@/utils/format';
import { validatePlate, validateYear } from '@/utils/validation';

const labels = { moto: 'Moto', bicicleta: 'Bicicleta', carro: 'Carro' };
const states = { approved: 'Aprovado', pending: 'Em análise', rejected: 'Recusado' };
const documents: Record<DeliveryVehicle, [DriverRegistrationDocumentKind, string][]> = {
  moto: [['vehicle_doc', 'CRLV-e da moto'], ['cnh_front', 'CNH • frente'], ['cnh_back', 'CNH • verso']],
  bicicleta: [['bike_photo', 'Foto da bicicleta']],
};

export function VehicleLabel({ vehicle: v }: { vehicle: DriverVehicle }) {
  return <span className="block min-w-0 break-words">
    <span className="block font-semibold text-cream">{v.model}</span>
    <span className="block text-sm text-cream-3">
      {[labels[v.vehicle_type], v.bike_kind === 'eletrica' ? 'Elétrica' : null, v.color,
        v.vehicle_type !== 'bicicleta' ? v.plate : null, v.model_year].filter(Boolean).join(' · ')}
    </span>
  </span>;
}

export function VehicleList({ driver }: { driver: Driver }) {
  const [vehicles, setVehicles] = useState<DriverVehicle[] | null>(null);
  const [error, setError] = useState(false);
  const [adding, setAdding] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (document.hidden) return;
      repository.getDriverVehicles(driver.id).then(rows => {
        if (active) { setVehicles(rows); setError(false); }
      }).catch(() => { if (active) setError(true); });
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => { active = false; document.removeEventListener('visibilitychange', refresh); };
  }, [driver.id, reload]);

  return <section className="card mb-5 p-5">
    <div className="flex items-center justify-between">
      <h2 className="display flex items-center gap-2 text-lg text-cream"><Bike size={19} className="text-amber" /> Meus veículos</h2>
      <button className="p-2 text-cream-3" aria-label="Atualizar veículos" onClick={() => setReload(x => x + 1)}><RefreshCw size={16} /></button>
    </div>
    {error ? <p role="alert">Falha ao carregar. Toque em atualizar.</p> : !vehicles ? <p>Carregando…</p> :
      vehicles.map(v => <div key={v.id} className="border-b border-ink-4 py-3 last:border-0">
        <VehicleLabel vehicle={v} />
        <div className="mt-1 flex items-center gap-1 text-xs font-medium text-amber">
          {v.status === 'approved' && <CircleCheck size={14} />}
          {driver.online && driver.selectedVehicleId === v.id ? 'Em uso' : states[v.status]}
        </div>
        {v.reason && <p className="mt-1 break-words text-sm text-cream-3">{v.reason}</p>}
      </div>)}
    <p className="mt-3 text-sm text-cream-3">Escolha um veículo aprovado ao ficar online.</p>
    <Button fullWidth variant="ghost" className="mt-4" leftIcon={<Plus size={16} />} onClick={() => setAdding(true)}>
      Adicionar veículo
    </Button>
    {adding && <AddVehicle driverId={driver.id} close={() => setAdding(false)}
      saved={() => { setAdding(false); setReload(x => x + 1); }} />}
  </section>;
}

function AddVehicle({ driverId, close, saved }: { driverId: string; close: () => void; saved: () => void }) {
  const toast = useToast();
  const [type, setType] = useState<DeliveryVehicle>('moto');
  const [kind, setKind] = useState<BikeKind>('convencional');
  const [model, setModel] = useState('');
  const [color, setColor] = useState('');
  const [plate, setPlate] = useState('');
  const [year, setYear] = useState('');
  const [photos, setPhotos] = useState<Partial<Record<DriverRegistrationDocumentKind, CapturedMedia>>>({});
  const [busy, setBusy] = useState(false);
  const moto = type === 'moto';
  const submit = async () => {
    if (busy) return;
    const error = model.trim().length < 2 || color.trim().length < 2 ? 'Informe modelo e cor.' :
      moto ? validatePlate(plate) || validateYear(year) : null;
    if (error) return toast.error(error);
    const files = documents[type].map(([key]) => photos[key]);
    if (files.some(f => !f)) return toast.error('Envie todas as fotos solicitadas.');
    setBusy(true);
    try {
      await repository.submitVehicle(driverId, {
        vehicle_type: type, model: model.trim(), color: color.trim(), plate: moto ? plate : 'N/A',
        model_year: moto ? Number(year) : null, bike_kind: moto ? null : kind,
      }, files as CapturedMedia[]);
      saved();
    } catch (e) {
      toast.error((e as Error).message);
    } finally { setBusy(false); }
  };
  return <Modal open onClose={() => { if (!busy) close(); }} title="Adicionar veículo"
    footer={<Button fullWidth loading={busy} onClick={submit}>Enviar para análise</Button>}>
    <fieldset disabled={busy} className="space-y-4">
      <div className="grid grid-cols-2 gap-2">
        {(['moto','bicicleta'] as const).map(t => <Button key={t} aria-pressed={type === t}
          variant={t === type ? 'amber' : 'ghost'} onClick={() => setType(t)}>{labels[t]}</Button>)}
      </div>
      {!moto && <label className="block text-sm">Tipo de bicicleta
        <select className="input mt-1" value={kind} onChange={e => setKind(e.target.value as BikeKind)}>
          <option value="convencional">Convencional</option><option value="eletrica">Elétrica</option>
        </select>
      </label>}
      <Input label="Marca e modelo" value={model} onChange={e => setModel(e.target.value)} maxLength={90} />
      <Input label="Cor" value={color} onChange={e => setColor(e.target.value)} maxLength={40} />
      {moto && <div className="grid grid-cols-2 gap-3">
        <Input label="Placa" value={plate} onChange={e => setPlate(formatPlate(e.target.value))} />
        <Input label="Ano" inputMode="numeric" maxLength={4} value={year} onChange={e => setYear(e.target.value.replace(/\D/g, ''))} />
      </div>}
      <p className="text-sm text-cream-3">A equipe vai conferir {moto ? 'o CRLV-e e a habilitação para moto' : 'a foto da bicicleta'} antes de liberar o veículo.</p>
      {documents[type].map(([key, label]) => <PhotoCapture key={key} kind={key} label={label}
        value={photos[key]} onCapture={photo => setPhotos(prev => ({ ...prev, [key]: photo }))} />)}
    </fieldset>
  </Modal>;
}
