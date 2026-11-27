import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ConfigInput,
  ConfigTextarea,
  ConfigSelect,
  ConfigActions,
  ConfigActionButtons,
  ConfigStatus,
  type ConfigSelectOption,
} from './form-controls';
import { ConfigPageRow } from './common';
import { AvatarProfileEditor } from './AvatarProfileEditor';
import {
  updateMemberProfile,
  type MemberProfileV1Response,
  type ProfileUpdateFields,
} from '@/infrastructure/account/api';

export interface ProfileEditSectionProps {
  profile: MemberProfileV1Response;
  /** Non-avatar profile details; avatar data itself never uses this shape. */
  details?: {
    phone?: string | null;
    location?: string | null;
    website?: string | null;
    birthdate?: string | null;
    gender?: string | null;
    preferred_language?: string | null;
  };
  onUpdated: () => void | Promise<void>;
}

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export const ProfileEditSection: React.FC<ProfileEditSectionProps> = ({ profile, details, onUpdated }) => {
  const { t } = useTranslation('settings/account');
  const original = {
    nickname: profile.nickname ?? '',
    bio: profile.bio ?? '',
    phone: details?.phone ?? '',
    location: details?.location ?? profile.location ?? '',
    website: details?.website ?? profile.website ?? '',
    birthdate: details?.birthdate ?? '',
    gender: details?.gender ?? '',
    preferredLanguage: details?.preferred_language ?? '',
  };
  const [nickname, setNickname] = useState(original.nickname);
  const [bio, setBio] = useState(original.bio);
  const [phone, setPhone] = useState(original.phone);
  const [location, setLocation] = useState(original.location);
  const [website, setWebsite] = useState(original.website);
  const [birthdate, setBirthdate] = useState(original.birthdate);
  const [gender, setGender] = useState(original.gender);
  const [preferredLanguage, setPreferredLanguage] = useState(original.preferredLanguage);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [urlError, setUrlError] = useState('');

  const hasChanges = !urlError && (
    nickname !== original.nickname || bio !== original.bio || phone !== original.phone ||
    location !== original.location || website !== original.website || birthdate !== original.birthdate ||
    gender !== original.gender || preferredLanguage !== original.preferredLanguage
  );

  const validateUrl = (value: string): boolean => !value || /^https?:\/\/.+/i.test(value);

  const handleSave = async () => {
    if (!hasChanges || urlError) return;
    const fields: ProfileUpdateFields = {};
    if (nickname !== original.nickname) fields.nickname = nickname.trim();
    if (bio !== original.bio) fields.bio = bio.trim();
    if (phone !== original.phone) fields.phone = phone.trim();
    if (location !== original.location) fields.location = location.trim();
    if (website !== original.website) fields.website = website.trim();
    if (birthdate !== original.birthdate) fields.birthdate = birthdate;
    if (gender !== original.gender) fields.gender = gender;
    if (preferredLanguage !== original.preferredLanguage) fields.preferred_language = preferredLanguage;
    setSaveStatus('saving');
    setErrorMsg('');
    try {
      await updateMemberProfile(fields);
      setSaveStatus('saved');
      await onUpdated();
    } catch (reason) {
      setSaveStatus('error');
      setErrorMsg(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const handleReset = () => {
    setNickname(original.nickname);
    setBio(original.bio);
    setPhone(original.phone);
    setLocation(original.location);
    setWebsite(original.website);
    setBirthdate(original.birthdate);
    setGender(original.gender);
    setPreferredLanguage(original.preferredLanguage);
    setUrlError('');
    setSaveStatus('idle');
    setErrorMsg('');
  };

  const genderOptions: ConfigSelectOption[] = [
    { value: '', label: t('profileEdit.genderPreferNotToSay', { defaultValue: 'Prefer not to say' }) },
    { value: 'male', label: t('profileEdit.genderMale', { defaultValue: 'Male' }) },
    { value: 'female', label: t('profileEdit.genderFemale', { defaultValue: 'Female' }) },
    { value: 'other', label: t('profileEdit.genderOther', { defaultValue: 'Other' }) },
  ];
  const languageOptions: ConfigSelectOption[] = [
    { value: 'zh-CN', label: '简体中文' },
    { value: 'en-US', label: 'English' },
  ];

  return (
    <div className="ai00-x-profile-edit-section">
      <AvatarProfileEditor key={profile.avatarRevision} profile={profile} onUpdated={onUpdated} />

      <ConfigPageRow label={t('profileEdit.nickname', { defaultValue: 'Nickname' })} align="center">
        <ConfigInput
          value={nickname}
          onChange={(event) => setNickname(event.target.value)}
          placeholder={t('profileEdit.nickname', { defaultValue: 'Nickname' })}
        />
      </ConfigPageRow>

      <ConfigPageRow label={t('profileEdit.bio', { defaultValue: 'Bio' })} align="start">
        <ConfigTextarea
          value={bio}
          onChange={(event) => setBio(event.target.value)}
          placeholder={t('profileEdit.bio', { defaultValue: 'Bio' })}
          minHeight={80}
        />
      </ConfigPageRow>

      <ConfigPageRow label={t('profileEdit.phone', { defaultValue: 'Phone' })} align="center">
        <ConfigInput
          value={phone}
          onChange={(event) => setPhone(event.target.value)}
          placeholder={t('profileEdit.phone', { defaultValue: 'Phone' })}
        />
      </ConfigPageRow>

      <ConfigPageRow label={t('profileEdit.location', { defaultValue: 'Location' })} align="center">
        <ConfigInput
          value={location}
          onChange={(event) => setLocation(event.target.value)}
          placeholder={t('profileEdit.location', { defaultValue: 'Location' })}
        />
      </ConfigPageRow>

      <ConfigPageRow label={t('profileEdit.website', { defaultValue: 'Website' })} align="center">
        <ConfigInput
          value={website}
          onChange={(event) => {
            const value = event.target.value;
            setWebsite(value);
            setUrlError(validateUrl(value) ? '' : t('profileEdit.invalidUrl', { defaultValue: 'URL must start with http:// or https://' }));
          }}
          placeholder="https://"
          error={urlError || undefined}
        />
      </ConfigPageRow>

      <ConfigPageRow label={t('profileEdit.birthdate', { defaultValue: 'Birthdate' })} align="center">
        <ConfigInput
          type="date"
          value={birthdate}
          onChange={(event) => setBirthdate(event.target.value)}
          max={new Date().toISOString().split('T')[0]}
        />
      </ConfigPageRow>

      <ConfigPageRow label={t('profileEdit.gender', { defaultValue: 'Gender' })} align="center">
        <ConfigSelect
          value={gender}
          onChange={(value) => setGender(String(value))}
          options={genderOptions}
        />
      </ConfigPageRow>

      <ConfigPageRow
        label={t('profileEdit.preferredLanguage', { defaultValue: 'Preferred Language' })}
        align="center"
      >
        <ConfigSelect
          value={preferredLanguage}
          onChange={(value) => setPreferredLanguage(String(value))}
          options={languageOptions}
        />
      </ConfigPageRow>

      <ConfigActions align="end">
        <ConfigActionButtons
          showCancel={false}
          showReset
          showSave
          hasChanges={hasChanges}
          isSaving={saveStatus === 'saving'}
          onSave={handleSave}
          onReset={handleReset}
          saveText={t('profileEdit.save', { defaultValue: 'Save' })}
          resetText={t('profileEdit.reset', { defaultValue: 'Reset' })}
        />
        {saveStatus === 'saved' && (
          <ConfigStatus icon="" type="success" message={t('profileEdit.saved', { defaultValue: 'Saved' })} />
        )}
        {saveStatus === 'error' && (
          <ConfigStatus
            icon=""
            type="error"
            message={t('profileEdit.saveFailed', { defaultValue: 'Save failed' }) + (errorMsg ? `: ${errorMsg}` : '')}
            multiline
          />
        )}
      </ConfigActions>
    </div>
  );
};

export default ProfileEditSection;
