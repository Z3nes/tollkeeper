// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

using System;
using System.Reflection;

internal static class StartupHook
{
    private static void Initialize()
    {
        if (Assembly.GetEntryAssembly().GetName().Name != "UnrealBuildTool")
            return;

        string state = Environment.GetEnvironmentVariable("UE5_HOST_STATE");
        if (String.IsNullOrEmpty(state))
            throw new InvalidOperationException("Missing Host UBT state directory.");

        // UE 5.7 uses Windows known folders, which do not follow APPDATA or USERPROFILE
        // in a normal Windows process. Seed its lazy path references before UBT starts.
        Type unreal = Assembly.Load("EpicGames.Build").GetType("EpicGames.Build.Unreal", true);
        foreach (string name in new[] { "UserSettingDirectory", "ApplicationSettingDirectory", "UserDirectory" })
        {
            Type directoryType = unreal.GetProperty(name).PropertyType;
            object directory = Activator.CreateInstance(directoryType, new object[] { state });
            const BindingFlags fields = BindingFlags.NonPublic | BindingFlags.Instance;
            var lazy = unreal.GetField("_" + name, BindingFlags.NonPublic | BindingFlags.Static).GetValue(null);
            lazy.GetType().GetField("_value", fields).SetValue(lazy, directory);
            lazy.GetType().GetField("_state", fields).SetValue(lazy, null);
            if (!Object.ReferenceEquals(unreal.GetProperty(name).GetValue(null), directory))
                throw new InvalidOperationException("UBT state redirection could not be verified.");
        }
    }
}
