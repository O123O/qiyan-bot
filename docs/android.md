# Android pairing and Google push

Use [QiYan server 1.12.0 or later](https://github.com/O123O/qiyan-bot/releases) and the [universal Android APK](https://github.com/O123O/qiyan-android/releases). One APK works with independent servers. You can read and send messages, preview files with control access and receive alerts over a live connection without a Firebase project. Set up Firebase Cloud Messaging (FCM) if you want alerts when the phone has disconnected without keeping background monitoring running.

## Pair a phone

1. [Configure and start QiYan](setup.md). Open the private Web UI. For a managed service, `qiyan-bot web-ui start` enables the listener and `qiyan-bot web-ui status` shows the sign-in URL. Treat that URL as an owner credential. Keep it out of screenshots, support tickets and proxy logs.
2. Use a private HTTPS origin the phone can reach. Keep the default listener on loopback behind your private tunnel or reverse proxy. Forward HTTP and WebSocket upgrades on the same origin. For a USB test, run `adb reverse tcp:9520 tcp:9520` and use the loopback Web UI on the computer. USB forwarding stops when you disconnect the cable.
3. Open **Linked devices → Link a phone** in the browser. In the Android app, scan the QR code within 60 seconds. Check the address and compare the codes on both screens before approving.
4. Choose **Read only** for conversations and traces. **Chat & worker controls** also permits agent instructions, interrupts, goal changes, uploads and previews of project files and recent uploads. A control device can request a project file even without a link in chat. Approve only trusted devices.

The app uses its own key and short-lived credentials. Revoke a lost phone in **Linked devices**. A phone needs a connection to the server to load conversations, even when FCM can deliver alerts.

## Set up FCM on the server

Only the server operator needs a Google account and a Firebase project. The APK contains no shared QiYan Firebase credentials. Use a phone with Google Play services and internet access. The server needs outbound access to Google for OAuth and FCM. No public inbound push endpoint is needed.

### 1. Register the Android app

In the [Firebase console](https://console.firebase.google.com/), create or open a project. Under **Project settings → General → Your apps**, register an Android app with package name `dev.qiyan.app`. Download its [google-services.json](https://firebase.google.com/docs/android/setup). The server reads the matching Android entry. You can use the published APK unchanged.

Use a [Firebase client API key](https://firebase.google.com/docs/projects/api-keys) restricted to the APIs required by Firebase. For [Android application restrictions](https://docs.cloud.google.com/api-keys/docs/add-restrictions-api-keys), allow the package and the signing certificate SHA-1 of the APK you installed. The GitHub release starting with 0.7.1 uses the following SHA-1.

```text
97:42:3A:56:AC:15:55:BA:2D:2B:20:73:54:36:B3:61:F8:91:AC:04
```

Locally built previews have a different certificate. Check your APK with `apksigner verify --print-certs path/to/app.apk`. Use the certificate SHA-1 for the Android restriction and the APK SHA-256 checksum to verify a download.

### 2. Authorize a sender

The simplest setup uses the same project for the Android app and the sender.

1. In Google Cloud, select that project and enable **Firebase Cloud Messaging API** under **APIs & Services → Library**.
2. Under **IAM & Admin → Service Accounts**, create a dedicated service account for this server. Grant its email address the **Firebase Cloud Messaging API Admin** role (`roles/firebasecloudmessaging.admin`) in the Android app's project. This grants the permission to send messages. Keep the account limited to this role.
3. Open the service account, choose **Keys → Add key → Create new key → JSON** and save the downloaded private key securely. QiYan 1.12 uses a service account JSON key. Follow your organization's key policy and [Google's key handling guidance](https://cloud.google.com/iam/docs/best-practices-for-managing-service-account-keys).

An existing service account in another project also works. Enable the API in the **sender** project and grant the role to its email in the **target** project that owns the Android app. Keep the target project's Android JSON. See [Google's cross-project instructions](https://firebase.google.com/docs/cloud-messaging/send/v1-api#authorize_a_service_account_from_a_different_project).

### 3. Install the two files privately

Run these commands as the QiYan service user. Replace the source paths with your downloads. Store both files outside repositories and worker projects.

```sh
install -d -m 700 "$HOME/.config/qiyan-bot/fcm"
install -m 600 /path/to/service-account.json "$HOME/.config/qiyan-bot/fcm/sender.json"
install -m 600 /path/to/google-services.json "$HOME/.config/qiyan-bot/fcm/android.json"
```

Keep the sender key on the server. Protect any backup and remove unnecessary copies from Downloads. The phone receives only the Android project ID, sender ID, app ID and client API key after authentication. Treat these four client values as visible to every linked device.

### 4. Configure the running process

**Keep these variables out of `~/.qiyan-bot/.env`.** QiYan 1.12 rejects unknown keys in that file. Use one of the methods below. Both variables contain absolute file paths. The optional `QIYAN_FCM_PROJECT_ID` must match the target Android project if supplied. Normally leave it unset.

#### systemd user service

Run `systemctl --user edit qiyan-bot.service` and add the following lines in the editable section. The `%h` specifier expands to the service user's home directory.

```ini
[Service]
Environment="QIYAN_FCM_CREDENTIALS=%h/.config/qiyan-bot/fcm/sender.json"
Environment="QIYAN_FCM_ANDROID_CONFIG=%h/.config/qiyan-bot/fcm/android.json"
```

Once any running work finishes, reload the unit and restart the service.

```sh
systemctl --user daemon-reload
systemctl --user restart qiyan-bot.service
systemctl --user is-active qiyan-bot.service
```

#### Foreground process

Stop the previous instance first. Start QiYan in the same shell where you set the variables.

```sh
export QIYAN_FCM_CREDENTIALS="$HOME/.config/qiyan-bot/fcm/sender.json"
export QIYAN_FCM_ANDROID_CONFIG="$HOME/.config/qiyan-bot/fcm/android.json"
qiyan-bot
```

## Verify delivery

1. Reconnect the phone after the restart. In **Connection settings**, allow Android notifications and turn on **Google push alerts**. Wait for **Ready for background alerts**. Enable **Rich notifications** if you want encrypted excerpts.
2. For a test, choose **Delivery → Always**, unmute the conversation and check quiet hours. Turn off **Background monitoring** and leave the app normally. Force-stopping the app can block notifications.
3. Complete a short worker task from the browser. Allow five seconds of idle time after the final answer plus delivery time. Check the phone and restore your preferred delivery mode. **Automatic** can suppress alerts while you use the Web UI.

Generic pushes include installation, route and event identifiers. Rich pushes add an encrypted, padded payload with conversation status and up to 160 characters of the final answer. Google can observe network and timing metadata. Details visible on the phone may be sensitive. See the [protocol and privacy notes](development/client-api-running.md#optional-google-push).

## Troubleshooting

- **No push switch** — Allow Android notifications, check both files are readable by the running service and reconnect. Confirm the Android file has exactly one matching package entry. Look for `push_configuration` in private service logs. A failed configuration can leave chat working. `config-check` alone does not test FCM.
- **Registration fails** — Check Play services, the client API key restrictions, the installed certificate and network access. Download the updated Android file if you changed its key.
- **Registered but no alert** — Verify the sender API, the IAM role in the target project and the delivery test above. Registration alone does not prove that Google accepts the server's send requests.
- **Several servers** — For simultaneous push, configure the same Firebase Android app on those trusted servers and enable push per pairing. Each server can have a separate sender account. Servers sharing a project may see the same installation ID. If servers use different Firebase apps, choose one for push and use direct monitoring for the others.
- **Rotating credentials** — Replace the private sender JSON, restart and verify delivery, then revoke the old key in Google Cloud. Changing the Firebase Android project requires the phone to opt in again.
