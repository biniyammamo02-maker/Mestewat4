                @JavascriptInterface
                public void setSimSpeaker(boolean on) {
                    try {
                        android.media.AudioManager am = (android.media.AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
                        if (am != null) {
                            am.setMode(android.media.AudioManager.MODE_IN_COMMUNICATION);
                            am.setSpeakerphoneOn(on);
                            int maxVoice = am.getStreamMaxVolume(android.media.AudioManager.STREAM_VOICE_CALL);
                            int maxMusic = am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC);
                            am.setStreamVolume(android.media.AudioManager.STREAM_VOICE_CALL, maxVoice, 0);
                            am.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, maxMusic, 0);
                        }
                    } catch (Exception e) {}
                }

                @JavascriptInterface
                public String getSimInfo() {
                    JSONObject info = new JSONObject();
                    try {
                        android.telephony.TelephonyManager tm = (android.telephony.TelephonyManager) ctx.getSystemService(Context.TELEPHONY_SERVICE);
                        String opName = tm != null ? tm.getNetworkOperatorName() : "";
                        String mnc = tm != null ? tm.getNetworkOperator() : "";
                        info.put("operator", opName);
                        info.put("mccMnc", mnc);
                    } catch (Exception e) {}
                    return info.toString();
                }

                @JavascriptInterface
                public void dialUssdOrSim(String numberOrCode, int simSlot) {
                    try {
                        String encoded = Uri.encode(numberOrCode);
                        Intent intent = new Intent(Intent.ACTION_CALL, Uri.parse("tel:" + encoded));
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        if (simSlot >= 0) {
                            intent.putExtra("com.android.phone.force.slot", true);
                            intent.putExtra("Cdma_Supp", true);
                            intent.putExtra("simSlot", simSlot);
                            intent.putExtra("com.android.phone.extra.slot", simSlot);
                        }
                        ctx.startActivity(intent);
                    } catch (Exception e) {
                        Intent dial = new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(numberOrCode)));
                        dial.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        ctx.startActivity(dial);
                    }
                }

                @JavascriptInterface
                public String getPhoneContacts() {
                    JSONArray arr = new JSONArray();
                    try {
                        android.database.Cursor cursor = ctx.getContentResolver().query(
                            android.provider.ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                            null, null, null, null
                        );
                        if (cursor != null) {
                            int nameIdx = cursor.getColumnIndex(android.provider.ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME);
                            int numIdx = cursor.getColumnIndex(android.provider.ContactsContract.CommonDataKinds.Phone.NUMBER);
                            while (cursor.moveToNext() && arr.length() < 150) {
                                String name = cursor.getString(nameIdx);
                                String num = cursor.getString(numIdx);
                                if (name != null && num != null) {
                                    JSONObject o = new JSONObject();
                                    o.put("name", name);
                                    o.put("phone", num);
                                    arr.put(o);
                                }
                            }
                            cursor.close();
                        }
                    } catch (Exception e) {}
                    return arr.toString();
                }
